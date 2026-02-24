export const config = {
  runtime: "edge",
};

const UPSTREAM_URL = "https://chatjimmy.ai/api/chat";

function stripStats(text) {
  return text.replace(/<\|stats\|>[\s\S]*?<\|\/stats\|>/g, "");
}

export default async function handler(req) {
  // CORS preflight
  if (req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: corsHeaders(),
    });
  }

  if (req.method !== "POST") {
    return json({ error: { message: "Method not allowed", type: "invalid_request_error" } }, 405);
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return json({ error: { message: "Invalid JSON", type: "invalid_request_error" } }, 400);
  }

  const messages = body.messages || [];
  const stream = body.stream || false;

  // Build upstream request
  const upstreamBody = {
    messages: messages.map((m) => ({
      role: m.role,
      content: m.content,
    })),
    chatOptions: {
      selectedModel: "llama3.1-8B",
      systemPrompt: "",
      topK: 8,
    },
    attachment: null,
  };

  const upstreamRes = await fetch(UPSTREAM_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(upstreamBody),
  });

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text();
    return json(
      { error: { message: `Upstream error: ${errText}`, type: "upstream_error" } },
      upstreamRes.status
    );
  }

  const requestId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "")}`;
  const created = Math.floor(Date.now() / 1000);

  if (stream) {
    // SSE streaming response
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const reader = upstreamRes.body.getReader();

    const readable = new ReadableStream({
      async start(controller) {
        const push = (text) => {
          const chunk = {
            id: requestId,
            object: "chat.completion.chunk",
            created,
            model: "llama3.1-8B",
            choices: [
              {
                index: 0,
                delta: { content: text },
                finish_reason: null,
              },
            ],
          };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
        };

        try {
          let buffer = "";
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const raw = decoder.decode(value, { stream: true });
            // <|stats|> only appears at the end; fast-path skip regex for normal chunks
            if (raw.includes("<|stats|>")) {
              buffer += raw;
            } else if (buffer) {
              // We're accumulating a partial stats block
              buffer += raw;
            } else {
              push(raw);
            }
          }
          // Flush anything before stats that was buffered
          if (buffer) {
            const cleaned = stripStats(buffer);
            if (cleaned) push(cleaned);
          }

          // Send finish chunk
          const finishChunk = {
            id: requestId,
            object: "chat.completion.chunk",
            created,
            model: "llama3.1-8B",
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: "stop",
              },
            ],
          };
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(finishChunk)}\n\n`));
          controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        } catch (e) {
          controller.error(e);
        } finally {
          controller.close();
        }
      },
    });

    return new Response(readable, {
      headers: {
        ...corsHeaders(),
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  } else {
    // Non-streaming: collect full response
    const rawText = await upstreamRes.text();
    const fullText = stripStats(rawText);

    return json({
      id: requestId,
      object: "chat.completion",
      created,
      model: "llama3.1-8B",
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: fullText,
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: 0,
        completion_tokens: 0,
        total_tokens: 0,
      },
    });
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(),
      "Content-Type": "application/json",
    },
  });
}

function corsHeaders() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}
