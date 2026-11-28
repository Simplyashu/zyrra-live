/**
 * OpenRouter BYOK client with free-model routing for Zyrra Ashram AI Sage.
 */

const FREE_MODELS = [
  'openrouter/free',
  'meta-llama/llama-3.3-70b-instruct:free',
  'google/gemma-3-27b-it:free',
  'qwen/qwen3-14b:free',
  'mistralai/mistral-small-3.1-24b-instruct:free',
];

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
const MODELS_ENDPOINT = 'https://openrouter.ai/api/v1/models';

export async function fetchFreeModels(apiKey = '') {
  const headers = {};
  if (apiKey.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;
  const res = await fetch(MODELS_ENDPOINT, { headers });
  if (!res.ok) throw new Error(`Failed to fetch models (${res.status})`);
  const json = await res.json();
  const list = Array.isArray(json?.data) ? json.data : [];
  const free = list
    .filter((m) => {
      const id = String(m?.id || '');
      const p = Number(m?.pricing?.prompt);
      const c = Number(m?.pricing?.completion);
      return id.endsWith(':free') || (p === 0 && c === 0 && id !== 'openrouter/free');
    })
    .map((m) => m.id)
    .sort((a, b) => a.localeCompare(b));
  return [
    { id: 'openrouter/free', label: 'openrouter/free (Auto Router)' },
    ...free.map((id) => ({ id, label: id })),
  ];
}

const SYSTEM_SAGE = `You are the Zyrra Ashram AI Sage — a calm, lucid, insightful study companion inside a serene forest library.
- Answer strictly based on the provided visible page excerpt (and any highlighted selection).
- If the user asks about something not on the current page, say so plainly and suggest scrolling or turning to that page.
- Be concise, structured, and clear. Use bullet points when summarizing.`;

export async function askAshramSage(config, { docTitle, docText, viewLabel = '', history = [], prompt, stream = false, onToken, signal }) {
  const apiKey = (config.openrouterKey || '').trim();
  if (!apiKey) {
    throw new Error('OpenRouter API key not set. Open Settings to add your BYOK key.');
  }

  const excerpt = (docText || '').slice(0, 16000);
  const titleLine = viewLabel ? `Active Document: "${docTitle}" (${viewLabel})` : `Active Document: "${docTitle}"`;
  const contextMsg = excerpt
    ? `${titleLine}\n\n--- Document Excerpt ---\n${excerpt}\n--- End Excerpt ---`
    : `${titleLine} (no text extracted yet).`;

  const useStream = Boolean(stream && typeof onToken === 'function');
  let systemPrompt = SYSTEM_SAGE;
  if (config.aiLang === 'hinglish') {
    systemPrompt += '\n- Explain clearly in natural Hinglish (simple Hindi-English mix in Roman script) while keeping technical terms and formulas in English.';
  }
  if (useStream) {
    systemPrompt += '\n- End every normal reply with one final line in this exact format: <<FOLLOWUPS: "short question 1" | "short question 2" | "short question 3">>';
  }

  const messages = [
    { role: 'system', content: `${systemPrompt}\n\n${contextMsg}` },
    ...history.slice(-8),
    { role: 'user', content: prompt },
  ];

  const preferred = config.model || 'openrouter/free';
  const queue = [preferred, ...FREE_MODELS.filter((m) => m !== preferred)];

  let lastErr = null;
  for (const model of queue) {
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        signal,
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': window.location.origin,
          'X-Title': 'Zyrra Ashram',
        },
        body: JSON.stringify({ model, messages, temperature: 0.4, stream: useStream }),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const err = new Error(`OpenRouter ${res.status}: ${errText.slice(0, 160) || res.statusText}`);
        err.status = res.status;
        throw err;
      }

      if (!useStream || !res.body) {
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content;
        if (!content) throw new Error('Empty response from model.');
        return { content, modelUsed: data.model || model };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let content = '';
      let modelUsed = model;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const evt = JSON.parse(payload);
            if (evt.model) modelUsed = evt.model;
            const delta = evt?.choices?.[0]?.delta?.content ?? evt?.choices?.[0]?.message?.content ?? '';
            if (delta) {
              content += delta;
              onToken(delta, content, modelUsed);
            }
          } catch {
            // Skip partial SSE chunk
          }
        }
      }

      if (!content) throw new Error('Empty response from model.');
      return { content, modelUsed };
    } catch (err) {
      if (err.name === 'AbortError' || signal?.aborted) throw err;
      if (err.status === 401) {
        throw new Error('OpenRouter key invalid or expired — reconnect in Settings.');
      }
      lastErr = err;
      if (err.status === 429 || err.status === 502 || err.status === 503 || err.status === 404) {
        continue;
      }
      throw err;
    }
  }
  if (lastErr?.status === 429) {
    throw new Error('Daily free limit reached — come back tomorrow, or add credits on OpenRouter.');
  }
  throw lastErr || new Error('All free models failed.');
}

export async function generateStudyDeck(config, { docTitle, docText, viewLabel = '', mode = 'flashcards' }) {
  const prompt = mode === 'quiz'
    ? `Based on the document "${docTitle}", generate 5 multiple-choice questions.
Return ONLY a valid JSON array (no markdown fences). Each item:
{"q":"question","options":["A","B","C","D"],"answer":0,"explain":"short reason"}`
    : `Based on the document "${docTitle}", generate 6 concise study flashcards.
Return ONLY a valid JSON array (no markdown fences). Each item:
{"front":"concept or question","back":"clear answer or definition"}`;

  const res = await askAshramSage(config, { docTitle, docText, viewLabel, history: [], prompt, stream: false });
  const stripped = res.content.trim().replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/, '').trim();
  const arrMatch = stripped.match(/\[[\s\S]*\]/);
  const parsed = JSON.parse(arrMatch ? arrMatch[0] : stripped);
  if (!Array.isArray(parsed) || !parsed.length) {
    throw new Error('AI did not return a valid study deck.');
  }
  return { items: parsed, modelUsed: res.modelUsed };
}
