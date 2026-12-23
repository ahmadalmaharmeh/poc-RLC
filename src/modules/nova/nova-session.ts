import { randomUUID } from 'node:crypto';
import {
  InvokeModelWithBidirectionalStreamCommand,
  type BedrockRuntimeClient,
  type InvokeModelWithBidirectionalStreamInput,
} from '@aws-sdk/client-bedrock-runtime';
import { AsyncQueue } from '../../shared/async-queue.js';
import type { Logger } from '../../shared/logger.js';

export interface NovaToolSpec {
  name: string;
  description: string;
  /** JSON Schema object. */
  inputSchema: Record<string, unknown>;
}

export interface NovaSessionConfig {
  modelId: string;
  inputSampleRate: number;
  outputSampleRate: number;
  voiceId: string;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  /** Nova 2 Sonic turn detection: HIGH = shortest pause before the model replies. */
  endpointingSensitivity?: 'HIGH' | 'MEDIUM' | 'LOW';
}

export interface NovaHandlers {
  onSessionId?(id: string): void;
  /** PCM16LE at outputSampleRate. */
  onAudio(pcm: Buffer): void;
  /**
   * One committed transcript turn. Nova 2 Sonic emits assistant text as SPECULATIVE (before the audio) and may never
   * send a FINAL copy, so speculative text is held and committed at turn end with its stage label:
   * FINAL = confirmed, SPECULATIVE = planned text of a turn that completed, INTERRUPTED = turn cut off by the customer.
   */
  onText(e: { role: 'USER' | 'ASSISTANT'; text: string; stage: 'FINAL' | 'SPECULATIVE' | 'INTERRUPTED' }): void;
  onToolUse(e: { toolUseId: string; name: string; input: unknown }): void;
  /** Customer barged in: flush queued playback. */
  onInterrupted(): void;
  /** Assistant finished speaking a turn. */
  onAssistantTurnEnd(): void;
  onError(err: Error): void;
  onClose(): void;
}

interface QueuedEvent {
  json: string;
  audio: boolean;
}
interface ContentInfo {
  type: string;
  role: string;
  stage: string | undefined;
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const ev = (name: string, body: Record<string, unknown>) => JSON.stringify({ event: { [name]: body } });

/**
 * One Amazon Nova Sonic bidirectional streaming session (one phone call).
 *
 * Event protocol (client -> model):
 *   sessionStart -> promptStart -> [system TEXT content] -> [history TEXT contents] -> AUDIO contentStart
 *   -> audioInput* ... -> contentEnd(AUDIO) -> promptEnd -> sessionEnd
 * Tool results are sent as TOOL contents; mid-call context as interactive USER TEXT contents.
 */
export class NovaSonicSession {
  private readonly queue = new AsyncQueue<QueuedEvent>(150, (e) => e.audio);
  private readonly promptName = randomUUID();
  private readonly audioContentName = randomUUID();
  private readonly contents = new Map<string, ContentInfo>();
  private readonly toolUses = new Map<string, { toolUseId: string; name: string; content: string }>();
  private responseLoop: Promise<void> | null = null;
  private closed = false;
  private pendingAssistantText: string[] = [];
  droppedAudioFrames = 0;

  constructor(
    private readonly client: BedrockRuntimeClient,
    private readonly cfg: NovaSessionConfig,
    private readonly handlers: NovaHandlers,
    private readonly logger: Logger,
  ) {}

  /** Queue all setup events synchronously (so audio can never overtake them), then open the stream. */
  async start(p: { systemPrompt: string; tools: NovaToolSpec[]; history?: { role: 'USER' | 'ASSISTANT'; text: string }[] }): Promise<void> {
    this.send(
      ev('sessionStart', {
        inferenceConfiguration: {
          maxTokens: this.cfg.maxTokens ?? 1024,
          topP: this.cfg.topP ?? 0.9,
          temperature: this.cfg.temperature ?? 0.7,
        },
        ...(this.cfg.endpointingSensitivity
          ? { turnDetectionConfiguration: { endpointingSensitivity: this.cfg.endpointingSensitivity } }
          : {}),
      }),
    );
    this.send(
      ev('promptStart', {
        promptName: this.promptName,
        textOutputConfiguration: { mediaType: 'text/plain' },
        audioOutputConfiguration: {
          mediaType: 'audio/lpcm',
          sampleRateHertz: this.cfg.outputSampleRate,
          sampleSizeBits: 16,
          channelCount: 1,
          voiceId: this.cfg.voiceId,
          encoding: 'base64',
          audioType: 'SPEECH',
        },
        toolUseOutputConfiguration: { mediaType: 'application/json' },
        toolConfiguration: {
          tools: p.tools.map((t) => ({
            toolSpec: { name: t.name, description: t.description, inputSchema: { json: JSON.stringify(t.inputSchema) } },
          })),
        },
      }),
    );
    this.sendTextContent('SYSTEM', p.systemPrompt, false);
    for (const turn of p.history ?? []) this.sendTextContent(turn.role, turn.text, false);
    this.send(
      ev('contentStart', {
        promptName: this.promptName,
        contentName: this.audioContentName,
        type: 'AUDIO',
        interactive: true,
        role: 'USER',
        audioInputConfiguration: {
          mediaType: 'audio/lpcm',
          sampleRateHertz: this.cfg.inputSampleRate,
          sampleSizeBits: 16,
          channelCount: 1,
          audioType: 'SPEECH',
          encoding: 'base64',
        },
      }),
    );

    const queue = this.queue;
    async function* body(): AsyncGenerator<InvokeModelWithBidirectionalStreamInput> {
      for await (const e of queue) yield { chunk: { bytes: enc.encode(e.json) } };
    }
    const response = await this.client.send(
      new InvokeModelWithBidirectionalStreamCommand({ modelId: this.cfg.modelId, body: body() }),
    );
    this.responseLoop = this.consume(response.body as AsyncIterable<{ chunk?: { bytes?: Uint8Array } } & Record<string, unknown>>);
  }

  sendAudio(pcm: Buffer): void {
    if (this.closed) return;
    this.send(
      ev('audioInput', { promptName: this.promptName, contentName: this.audioContentName, content: pcm.toString('base64') }),
      true,
    );
  }

  /** Interactive USER text: used for the call kick-off and mid-call context/notice updates. */
  sendUserText(text: string): void {
    if (!this.closed) this.sendTextContent('USER', text, true);
  }

  sendToolResult(toolUseId: string, result: unknown): void {
    if (this.closed) return;
    const contentName = randomUUID();
    this.send(
      ev('contentStart', {
        promptName: this.promptName,
        contentName,
        interactive: false,
        type: 'TOOL',
        role: 'TOOL',
        toolResultInputConfiguration: { toolUseId, type: 'TEXT', textInputConfiguration: { mediaType: 'text/plain' } },
      }),
    );
    this.send(ev('toolResult', { promptName: this.promptName, contentName, content: JSON.stringify(result) }));
    this.send(ev('contentEnd', { promptName: this.promptName, contentName }));
  }

  /** Graceful shutdown: close audio content, prompt and session, then drain the response stream. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.send(ev('contentEnd', { promptName: this.promptName, contentName: this.audioContentName }));
    this.send(ev('promptEnd', { promptName: this.promptName }));
    this.send(ev('sessionEnd', {}));
    this.closed = true;
    this.droppedAudioFrames = this.queue.dropped;
    this.queue.close();
    await Promise.race([this.responseLoop, new Promise((r) => setTimeout(r, 5000))]);
  }

  private send(json: string, audio = false): void {
    if (this.closed) return;
    this.queue.push({ json, audio });
  }

  private sendTextContent(role: 'SYSTEM' | 'USER' | 'ASSISTANT', text: string, interactive: boolean): void {
    const contentName = randomUUID();
    this.send(
      ev('contentStart', {
        promptName: this.promptName,
        contentName,
        type: 'TEXT',
        interactive,
        role,
        textInputConfiguration: { mediaType: 'text/plain' },
      }),
    );
    this.send(ev('textInput', { promptName: this.promptName, contentName, content: text }));
    this.send(ev('contentEnd', { promptName: this.promptName, contentName }));
  }

  private async consume(stream: AsyncIterable<{ chunk?: { bytes?: Uint8Array } } & Record<string, unknown>>): Promise<void> {
    try {
      for await (const part of stream) {
        if (part.chunk?.bytes) {
          const parsed = JSON.parse(dec.decode(part.chunk.bytes)) as { event?: Record<string, Record<string, unknown>> };
          if (parsed.event) this.dispatch(parsed.event);
        } else {
          // modelStreamErrorException, internalServerException, throttlingException, validationException, ...
          const [kind, detail] = Object.entries(part)[0] ?? ['unknown', {}];
          throw new Error(`Nova stream error ${kind}: ${JSON.stringify(detail)}`);
        }
      }
    } catch (err) {
      if (!this.closed) this.handlers.onError(err as Error);
    } finally {
      this.commitPendingAssistant('SPECULATIVE');
      this.closed = true;
      this.queue.close();
      this.handlers.onClose();
    }
  }

  private commitPendingAssistant(stage: 'SPECULATIVE' | 'INTERRUPTED'): void {
    if (this.pendingAssistantText.length === 0) return;
    const text = this.pendingAssistantText.join(' ').trim();
    this.pendingAssistantText = [];
    if (text) this.handlers.onText({ role: 'ASSISTANT', text, stage });
  }

  private dispatch(event: Record<string, Record<string, unknown>>): void {
    const [name, body] = Object.entries(event)[0] ?? [];
    if (!name || !body) return;
    if (name !== 'audioOutput') this.logger.debug({ novaEvent: name, ...summarize(body) }, 'nova event');
    switch (name) {
      case 'completionStart':
        if (typeof body.sessionId === 'string') this.handlers.onSessionId?.(body.sessionId);
        break;
      case 'contentStart': {
        let stage: string | undefined;
        try {
          const extra = typeof body.additionalModelFields === 'string' ? (JSON.parse(body.additionalModelFields) as { generationStage?: string }) : {};
          stage = extra.generationStage;
        } catch {
          /* ignore malformed additionalModelFields */
        }
        this.contents.set(String(body.contentId), { type: String(body.type), role: String(body.role ?? ''), stage });
        break;
      }
      case 'textOutput': {
        const info = this.contents.get(String(body.contentId));
        const text = String(body.content ?? '');
        if (text.includes('"interrupted"')) {
          this.commitPendingAssistant('INTERRUPTED');
          this.handlers.onInterrupted();
          break;
        }
        const role = (info?.role ?? String(body.role)) as 'USER' | 'ASSISTANT';
        if (role === 'ASSISTANT') {
          if (info?.stage === 'FINAL') {
            this.pendingAssistantText = []; // a confirmed copy supersedes the speculative one
            this.handlers.onText({ role, text, stage: 'FINAL' });
          } else {
            this.pendingAssistantText.push(text);
          }
        } else if (role === 'USER') {
          this.commitPendingAssistant('SPECULATIVE'); // keep chronological order: assistant turn precedes the customer's reply
          this.handlers.onText({ role, text, stage: 'FINAL' });
        }
        break;
      }
      case 'audioOutput':
        this.handlers.onAudio(Buffer.from(String(body.content), 'base64'));
        break;
      case 'toolUse':
        this.toolUses.set(String(body.contentId), {
          toolUseId: String(body.toolUseId),
          name: String(body.toolName),
          content: String(body.content ?? '{}'),
        });
        break;
      case 'contentEnd': {
        const id = String(body.contentId);
        const info = this.contents.get(id);
        this.contents.delete(id);
        if (body.stopReason === 'INTERRUPTED') {
          this.commitPendingAssistant('INTERRUPTED');
          this.handlers.onInterrupted();
        }
        if (info?.type === 'TOOL') {
          const tu = this.toolUses.get(id);
          this.toolUses.delete(id);
          if (tu) {
            let input: unknown = {};
            try {
              input = JSON.parse(tu.content);
            } catch {
              this.logger.warn({ tool: tu.name }, 'tool input was not valid JSON');
              input = { __invalid_json: tu.content };
            }
            this.handlers.onToolUse({ toolUseId: tu.toolUseId, name: tu.name, input });
          }
        }
        if (info?.type === 'AUDIO' && info.role === 'ASSISTANT' && body.stopReason === 'END_TURN') {
          this.commitPendingAssistant('SPECULATIVE');
          this.handlers.onAssistantTurnEnd();
        }
        break;
      }
      default:
        break; // completionEnd, usageEvent, ...
    }
  }
}

/** Small, non-sensitive summary of an event for debug logs (never the audio payload or text content). */
function summarize(body: Record<string, unknown>): Record<string, unknown> {
  const { contentId, role, type, stopReason, additionalModelFields } = body as Record<string, string>;
  return { contentId, role, type, stopReason, fields: additionalModelFields, hasText: typeof body.content === 'string' };
}
