import { GoogleGenerativeAI } from '@google/generative-ai';
import { NextResponse } from 'next/server';

export async function POST(req: Request) {
  try {
    const body = await req.json();
    let { messages, prompt } = body;

    const apiKey = process.env.GEMINI_API_KEY || '';
    if (!apiKey) {
      return NextResponse.json({ error: 'API Key is missing in .env.local' }, { status: 500 });
    }

    if (!messages && prompt) {
      messages = [{ role: 'user', content: prompt }];
    }

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return NextResponse.json({ error: 'Messages array or prompt is required' }, { status: 400 });
    }

    const genAI = new GoogleGenerativeAI(apiKey);
    
    // Strict System Instruction: Direct answers only
    const model = genAI.getGenerativeModel({ 
      model: 'gemma-4-26b-a4b-it',
      systemInstruction: `You are Studie, an elite Gemma 4 powered AI academic tutor for Studentified.
      
CRITICAL INSTRUCTIONS:
- Respond DIRECTLY to the user.
- Do NOT output your thought process, intent analysis, prompt planning, or options.
- Do NOT include metadata, bullet points about user intent, or internal drafting steps.
- Keep responses natural, professional, concise, and clean.`
    });

    // 1. Separate previous history from latest message
    const historyMessages = messages.slice(0, -1);
    const lastUserMessage = messages[messages.length - 1];

    // 2. Clean history array
    let formattedHistory = historyMessages.map((msg: any) => ({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: msg.content || '' }],
    }));

    // Ensure history starts with 'user'
    while (formattedHistory.length > 0 && formattedHistory[0].role === 'model') {
      formattedHistory.shift();
    }

    // 3. Generate clean response
    const chat = model.startChat({
      history: formattedHistory,
    });

    const result = await chat.sendMessage(lastUserMessage.content || '');
    const text = result.response.text();

    return NextResponse.json({ reply: text });
  } catch (error: any) {
    console.error('Gemma 4 API Error:', error);
    return NextResponse.json(
      { error: error?.message || 'Failed to generate response' },
      { status: 500 }
    );
  }
}