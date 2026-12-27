export const EDGE_FUNCTION_TEMPLATES = [
  {
    value: 'hello-world',
    name: 'Simple Hello World',
    description: 'Basic function that returns a JSON response',
    content: `// Setup type definitions for built-in Openstead Runtime APIs
interface ReqPayload {
  name: string;
}

console.info("server started");

export default {
  fetch: async (req: Request) => {
    const { name }: ReqPayload = await req.json();
    return Response.json({
      message: \`Hello \${name}!\`,
    });
  },
};`,
  },
  {
    value: 'database-access',
    name: 'Openstead Database Access',
    description: 'Query your Openstead database through its REST API',
    content: `// Setup type definitions for built-in Openstead Runtime APIs
export default {
  fetch: async (req: Request) => {
    const token = req.headers.get("Authorization");
    if (!token) return Response.json({ error: "Sign in first" }, { status: 401 });
    const user = await fetch(\`\${Deno.env.get("OPENSTEAD_URL")}/auth/v1/user\`, {
      headers: { apikey: Deno.env.get("OPENSTEAD_ANON_KEY")!, Authorization: token },
    });
    if (!user.ok) return Response.json({ error: "Sign in first" }, { status: 401 });
    // Replace table_name with your table and configure Row Level Security.
    const response = await fetch(\`\${Deno.env.get("OPENSTEAD_URL")}/rest/v1/table_name?select=*\`, {
      headers: {
        apikey: Deno.env.get("OPENSTEAD_ANON_KEY")!,
        Authorization: token,
      },
    });
    return new Response(response.body, { status: response.status, headers: {
      "Content-Type": "application/json",
    } });
  },
};`,
  },
  {
    value: 'storage-upload',
    name: 'Openstead Storage Upload',
    description: 'Upload files to Openstead Storage',
    content: `// Setup type definitions for built-in Openstead Runtime APIs
export default {
  fetch: async (req: Request) => {
    const token = req.headers.get("Authorization");
    if (!token) return Response.json({ error: "Sign in first" }, { status: 401 });
    const file = (await req.formData()).get("file");
    if (!(file instanceof File)) return Response.json({ error: "Upload a file" }, { status: 400 });
    // Replace your-bucket with a bucket your users can write to.
    const path = encodeURIComponent(file.name);
    const response = await fetch(\`\${Deno.env.get("OPENSTEAD_URL")}/storage/v1/object/your-bucket/\${path}\`, {
      method: "POST",
      headers: {
        apikey: Deno.env.get("OPENSTEAD_ANON_KEY")!,
        Authorization: token,
        "Content-Type": file.type || "application/octet-stream",
      },
      body: file,
    });
    return new Response(response.body, { status: response.status, headers: {
      "Content-Type": "application/json",
    } });
  },
};`,
  },
  {
    value: 'node-api',
    name: 'Node Built-in API Example',
    description: 'Example using Node.js built-in crypto and http modules',
    content: `// Setup type definitions for built-in Openstead Runtime APIs
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import process from "node:process";

const generateRandomString = (length) => {
  const buffer = randomBytes(length);
  return buffer.toString('hex');
};

const randomString = generateRandomString(10);
console.log(randomString);

const server = createServer((req, res) => {
  const message = \`Hello\`;
  res.end(message);
});

server.listen(9999);`,
  },
  {
    value: 'express',
    name: 'Express Server',
    description: 'Example using Express.js for routing',
    content: `// Setup type definitions for built-in Openstead Runtime APIs
import express from "npm:express@4.18.2";

const app = express();

// TODO: replace slug with Function's slug
app.get("/slug/*", (req, res) => {
  res.send("Welcome to Openstead");
});

app.listen(8000);`,
  },
  {
    value: 'stream-text-with-ai-sdk',
    name: 'Stream text with AI SDK',
    description: 'Generate and stream text with Vercel AI SDK',
    content: `/*
 * Setup OPENAI_API_KEY secret to get started.
 * For usage with useChat, point transport.api to this endpoint
 * and include your publishable key as ApiKey: <key> in transport.headers.
 */

import { createOpenAI } from "npm:@ai-sdk/openai";
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  streamText,
  toUIMessageStream,
} from "npm:ai";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Max-Age": "3600",
  Vary: "Access-Control-Request-Headers",
};

class ClientError extends Error {}

const openai = createOpenAI({
  apiKey: Deno.env.get("OPENAI_API_KEY"),
});

const SYSTEM_PROMPT = "You are a helpful AI assistant.";

export default {
  fetch: async (req: Request) => {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    try {
      const body = await req.json().catch(() => {
        throw new ClientError("Invalid JSON payload");
      }) as { messages?: unknown; model?: unknown };

      const { messages, model: modelName } = body;

      if (!Array.isArray(messages)) {
        throw new ClientError("Request must include a messages array");
      }

      const normalizedMessages = await convertToModelMessages(messages);

      const model = openai(
        typeof modelName === "string" ? modelName : "gpt-5.1-chat-latest",
      );

      const result = streamText({
        model,
        messages: normalizedMessages,
        instructions: SYSTEM_PROMPT,
      });

      const stream = toUIMessageStream({
        stream: result.stream,
        sendReasoning: true,
        sendSources: true,
      });

      const response = createUIMessageStreamResponse({ stream });
      for (const [key, value] of Object.entries(cors)) response.headers.set(key, value);
      return response;
    } catch (err) {
      if (err instanceof ClientError) {
        return Response.json({ error: err.message }, { status: 400, headers: cors });
      }

      console.error("Assistant chat error:", err);
      return Response.json({
        error: "Failed to process chat request",
        details: err instanceof Error ? err.message : String(err),
      }, { status: 500, headers: cors });
    }
  },
};`,
  },
  {
    value: 'generate-recipes-with-ai-sdk',
    name: 'Generate recipes with AI SDK',
    description: 'Generate structured cooking recipes with Vercel AI SDK',
    content: `/*
 * 1) Setup OPENAI_API_KEY secret to get started.
 * 2) Call this endpoint with { prompt, model? } to generate a recipe object matching the schema below.
 */
import { createOpenAI } from "npm:@ai-sdk/openai";
import { generateText, Output } from "npm:ai";
import { z } from "npm:zod";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Max-Age": "3600",
  Vary: "Access-Control-Request-Headers",
};

class ClientError extends Error {}

const openai = createOpenAI({
  apiKey: Deno.env.get("OPENAI_API_KEY"),
});

const RecipeSchema = z.object({
  recipe: z.object({
    name: z.string(),
    ingredients: z.array(z.string()),
    steps: z.array(z.string()),
  }),
});

const SYSTEM_PROMPT =
  "You are a recipe generator. Always return a structured recipe matching the given schema.";

export default {
  fetch: async (req: Request) => {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    try {
      const body = await req.json().catch(() => {
        throw new ClientError("Invalid JSON payload");
      }) as {
        model?: unknown;
        prompt?: unknown;
      };

      const { model: modelName, prompt } = body;

      if (typeof prompt !== "string" || !prompt.trim()) {
        throw new ClientError("Request must include a non-empty prompt string");
      }

      const model = openai(
        typeof modelName === "string" ? modelName : "gpt-5.1-chat-latest",
      );

      const result = await generateText({
        model,
        instructions: SYSTEM_PROMPT,
        prompt,
        output: Output.object({
          schema: RecipeSchema,
        }),
      });

      return Response.json(result.output, { status: 200, headers: cors });
    } catch (err) {
      if (err instanceof ClientError) {
        return Response.json({ error: err.message }, { status: 400, headers: cors });
      }

      console.error("generateText error:", err);
      console.error("Assistant chat error:", err);
      return Response.json({
        error: "Failed to process generateText request",
        details: err instanceof Error ? err.message : String(err),
      }, { status: 500, headers: cors });
    }
  },
};`,
  },
  {
    value: 'stripe-webhook',
    name: 'Stripe Webhook Example',
    description: 'Handle Stripe webhook events securely',
    content: `// Setup type definitions for built-in Openstead Runtime APIs
// Disable JWT verification in function settings; Stripe's signature verifies each request.
import Stripe from "npm:stripe";

const stripe = new Stripe(Deno.env.get("STRIPE_SECRET_KEY")!);

export default {
  fetch: async (req: Request) => {
    const body = await req.text();
    const sig = req.headers.get("stripe-signature")!;

    let event: Stripe.Event;
    try {
      event = await stripe.webhooks.constructEventAsync(
        body,
        sig,
        Deno.env.get("STRIPE_WEBHOOK_SECRET")!,
      );
    } catch {
      return Response.json({ error: "Invalid signature" }, { status: 401 });
    }

    console.log(\`🔔 Event received: \${event.id}\`)
    return Response.json({ received: true });
  },
};
`,
  },
  {
    value: 'resend-email',
    name: 'Send Emails',
    description: 'Send emails using the Resend API',
    content: `// Setup type definitions for built-in Openstead Runtime APIs
const RESEND_API_KEY = Deno.env.get("RESEND_API_KEY")!;

export default {
  fetch: async (req: Request) => {
    const token = req.headers.get("Authorization");
    if (!token) return Response.json({ error: "Sign in first" }, { status: 401 });
    const user = await fetch(\`\${Deno.env.get("OPENSTEAD_URL")}/auth/v1/user\`, {
      headers: { apikey: Deno.env.get("OPENSTEAD_ANON_KEY")!, Authorization: token },
    });
    if (!user.ok) return Response.json({ error: "Sign in first" }, { status: 401 });
    const { to, subject, html } = await req.json();
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: \`Bearer \${RESEND_API_KEY}\`,
      },
      body: JSON.stringify({
        from: "you@example.com",
        to,
        subject,
        html,
      }),
    });
    const data = await res.json();

    return Response.json(data);
  },
};`,
  },
  {
    value: 'image-transform',
    name: 'Image Transformation',
    description: 'Transform images using ImageMagick WASM',
    content: `// Setup type definitions for built-in Openstead Runtime APIs
import {
  ImageMagick,
  initializeImageMagick,
} from "npm:@imagemagick/magick-wasm@0.0.30";

await initializeImageMagick();

export default {
  fetch: async (req: Request) => {
    const formData = await req.formData();
    const file = formData.get("file");
    const content = await file.arrayBuffer();

    const result = await ImageMagick.read(new Uint8Array(content), (img) => {
      img.resize(500, 300);
      img.blur(60, 5);
      return img.write((data) => data);
    });

    return new Response(
      result,
      { headers: { "Content-Type": "image/png" } },
    );
  },
};`,
  },
  {
    value: 'websocket-server',
    name: 'WebSocket Server Example',
    description: 'Create a real-time WebSocket server',
    content: `// Setup type definitions for built-in Openstead Runtime APIs
export default {
  fetch: async (req: Request) => {
    const upgrade = req.headers.get("upgrade") || "";
    if (upgrade.toLowerCase() != "websocket") {
      return new Response("request isn't trying to upgrade to websocket.");
    }

    const { socket, response } = Deno.upgradeWebSocket(req);

    socket.onopen = () => {
      console.log("client connected!");
      socket.send("Welcome to Openstead Edge Functions!");
    };

    socket.onmessage = (e) => {
      console.log("client sent message:", e.data);
      socket.send(new Date().toString());
    };

    return response;
  },
};`,
  },
]
