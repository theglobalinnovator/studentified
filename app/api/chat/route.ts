import { GoogleGenAI } from '@google/genai';
import { NextResponse } from 'next/server';

const DEFAULT_PRIMARY_MODEL = 'gemini-3.8-flash';
const ALLOWED_MODELS = [
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-4-carbon',
  'gemini-4-argon',
] as const;

type AllowedModel = (typeof ALLOWED_MODELS)[number];
type GeminiRole = 'user' | 'model';

interface GeminiHistoryItem {
  role: GeminiRole;
  parts: Array<{ text: string }>;
}

const BASE_SYSTEM_INSTRUCTION = `You are Studie, a sharp, friendly AI study companion built for Studentified.

How to respond:
- Be concise, clear, and straight to the point. Keep answers short and practical unless asked for a deep dive.
- Skip filler intros and generic fluff. Jump straight into helping.
- Talk like a smart, supportive study partner, not a stiff textbook or corporate assistant.
- Use earlier conversation context naturally so the user never feels like they are starting from scratch.
- Never use asterisks (* or **), pound/hash signs (#), backticks (\`), or horizontal rule dashes (---) in your response. Use clean plain text, short paragraphs, numbered lines (1., 2.), or simple hyphens (-) only when needed, with blank lines between sections.`;

interface ChatMsg {
  role: 'user' | 'assistant' | 'model';
  content: string;
}

function resolveModel(requestedModel: unknown): AllowedModel {
  if (
    typeof requestedModel === 'string' &&
    (ALLOWED_MODELS as readonly string[]).includes(requestedModel)
  ) {
    return requestedModel as AllowedModel;
  }
  return DEFAULT_PRIMARY_MODEL;
}

function getCandidateOrder(selectedModel: AllowedModel): AllowedModel[] {
  const ordered: AllowedModel[] = [selectedModel];
  for (const candidate of ALLOWED_MODELS) {
    if (!ordered.includes(candidate)) {
      ordered.push(candidate);
    }
  }
  return ordered;
}

function normalizeMessages(rawMessages: any[]): ChatMsg[] {
  return rawMessages
    .map((msg) => ({
      role: (msg?.role === 'assistant' || msg?.role === 'model' ? 'model' : 'user') as
        | 'user'
        | 'model',
      content: String(msg?.content ?? '').trim(),
    }))
    .filter((msg) => msg.content.length > 0);
}

function cleanPlainTextOutput(rawText: string): string {
  return rawText
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, (block) =>
      block.replace(/^```[^\n]*\n?/, '').replace(/\n?```$/, '')
    )
    .replace(/`+/g, '')
    .replace(/\*+/g, '')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*_]{3,}\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);

    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(err: any): boolean {
  const msg = String(err?.message || err || '');
  return (
    msg.includes('503') ||
    msg.includes('UNAVAILABLE') ||
    msg.includes('429') ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('timed out')
  );
}

async function buildMemorySummary(
  ai: GoogleGenAI,
  modelName: string,
  olderMessages: ChatMsg[],
  existingMemory: string
): Promise<string> {
  if (olderMessages.length === 0) return existingMemory;

  const transcript = olderMessages
    .slice(-12)
    .map((m) => `${m.role === 'user' ? 'Student' : 'Studie'}: ${m.content}`)
    .join('\n');

  const promptText = existingMemory
    ? `Update this memory with any new facts, topics, or goals from the recent turns below. Keep it to 4-6 short plain lines:\n\nExisting memory:\n${existingMemory}\n\nRecent older turns:\n${transcript}`
    : `Summarize the key facts, topics studied, student goals, and unresolved questions from this earlier conversation in 4-6 short plain lines:\n\n${transcript}`;

  const summaryResponse = await withTimeout(
    ai.models.generateContent({
      model: modelName,
      contents: promptText,
      config: {
        systemInstruction:
          'Extract compact factual memory only. Plain text only, no asterisks or markdown symbols.',
        temperature: 0.2,
      },
    }),
    6000,
    'Memory summary'
  );

  const cleaned = cleanPlainTextOutput(summaryResponse.text ?? '');
  return cleaned || existingMemory;
}

async function callModelOnce(
  ai: GoogleGenAI,
  modelName: string,
  history: GeminiHistoryItem[],
  userMessage: string,
  memorySummary: string,
  timeoutMs: number
): Promise<string> {
  const systemInstruction = memorySummary
    ? `${BASE_SYSTEM_INSTRUCTION}\n\nEarlier conversation memory:\n${memorySummary}`
    : BASE_SYSTEM_INSTRUCTION;

  const chat = ai.chats.create({
    model: modelName,
    history,
    config: {
      systemInstruction,
      temperature: 0.6,
    },
  });

  const response = await withTimeout(
    chat.sendMessage({ message: userMessage }),
    timeoutMs,
    `Gemini (${modelName})`
  );

  return cleanPlainTextOutput(response.text ?? '');
}

async function generateWithRetryAndFallback(
  ai: GoogleGenAI,
  selectedModel: AllowedModel,
  history: GeminiHistoryItem[],
  userMessage: string,
  memorySummary: string
): Promise<{ reply: string; modelUsed: string }> {
  const candidates = getCandidateOrder(selectedModel).slice(0, 2);
  let lastError: any;

  for (const modelName of candidates) {
    try {
      const reply = await callModelOnce(
        ai,
        modelName,
        history,
        userMessage,
        memorySummary,
        9000
      );
      return { reply, modelUsed: modelName };
    } catch (err: any) {
      lastError = err;
      console.warn(`[/api/chat] ${modelName} failed: ${err?.message || err}`);

      if (isRetryableError(err)) {
        await sleep(350);
      }
    }
  }

  throw lastError;
}

export async function POST(req: Request) {
  const startedAt = Date.now();
  try {
    const body = await req.json();
    let { messages, prompt, memory, model } = body;
    const selectedModel = resolveModel(model);

    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return NextResponse.json(
        { error: 'GEMINI_API_KEY is missing in environment variables.' },
        { status: 500 }
      );
    }

    if (!messages && prompt) {
      messages = [{ role: 'user', content: prompt }];
    }

    if (!Array.isArray(messages) || messages.length === 0) {
      return NextResponse.json(
        { error: 'Messages array or prompt is required.' },
        { status: 400 }
      );
    }

    const cleaned = normalizeMessages(messages);
    if (cleaned.length === 0) {
      return NextResponse.json(
        { error: 'Message content cannot be empty.' },
        { status: 400 }
      );
    }

    const latestUserMsg = cleaned[cleaned.length - 1];
    const priorMessages = cleaned.slice(0, -1);

    const RECENT_WINDOW = 10;
    const recentPrior = priorMessages.slice(-RECENT_WINDOW);
    const olderPrior = priorMessages.slice(0, -RECENT_WINDOW);

    const formattedRecentHistory: GeminiHistoryItem[] = recentPrior
      .filter((m): m is ChatMsg & { role: GeminiRole } =>
        m.role === 'user' || m.role === 'model'
      )
      .map((m) => ({
        role: m.role,
        parts: [{ text: m.content }],
      }));

    while (
      formattedRecentHistory.length > 0 &&
      formattedRecentHistory[0].role === 'model'
    ) {
      formattedRecentHistory.shift();
    }

    console.log(
      `[/api/chat] start | selected=${selectedModel} prior=${priorMessages.length} older=${olderPrior.length}`
    );

    const ai = new GoogleGenAI({ apiKey });

    let compiledMemory = typeof memory === 'string' ? memory.trim() : '';
    const shouldRefreshMemory =
      olderPrior.length >= 6 && (!compiledMemory || olderPrior.length % 4 === 0);

    if (shouldRefreshMemory) {
      try {
        compiledMemory = await buildMemorySummary(
          ai,
          selectedModel,
          olderPrior,
          compiledMemory
        );
      } catch (memErr: any) {
        console.warn('[/api/chat] memory summary skipped:', memErr?.message || memErr);
      }
    }

    const { reply, modelUsed } = await generateWithRetryAndFallback(
      ai,
      selectedModel,
      formattedRecentHistory,
      latestUserMsg.content,
      compiledMemory
    );

    console.log(`[/api/chat] done in ${Date.now() - startedAt}ms (${modelUsed})`);
    return NextResponse.json({
      reply: reply || 'No response received.',
      modelUsed,
      memory: compiledMemory,
    });
  } catch (error: any) {
    const statusCode = String(error?.message || '').includes('503') ? 503 : 500;
    const userMessage =
      statusCode === 503
        ? 'Gemini is experiencing a temporary traffic spike right now. Switch models or try again in a moment.'
        : error?.message || 'Failed to generate response.';

    console.error(`[/api/chat] error after ${Date.now() - startedAt}ms:`, error);
    return NextResponse.json({ error: userMessage }, { statusCode });
  }
}