import { createGroq } from "@ai-sdk/groq";
import { convertToModelMessages, streamText, stepCountIs, type UIMessage } from "ai";
import { readJson, requireUser } from "@/lib/api";
import { buildSystemPrompt } from "@/lib/agent-prompt";
import { createAgentTools, isExplicitApproval } from "@/lib/agent-tools";
import { AppError, errorResponse } from "@/lib/errors";
import { pruneStaleOrderOutputs, readLiveOrder } from "@/lib/order-state";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(req: Request) {
  try {
    const user = await requireUser(req);
    const body = await readJson(req);
    const uiMessages = body.messages as UIMessage[];
    const conversationId = typeof body.conversationId === "string" ? body.conversationId : undefined;
    if (!Array.isArray(uiMessages) || uiMessages.length === 0) {
      throw new AppError("VALIDATION_ERROR", "messages must be a non-empty array.");
    }

    const latestUserText = [...uiMessages]
      .reverse()
      .find((message) => message.role === "user")
      ?.parts?.filter((part) => part.type === "text")
      .map((part) => (part as { text?: string }).text ?? "")
      .join(" ")
      .trim();
    const approved = isExplicitApproval(latestUserText);
    const apiKey = process.env.GROQ_API_KEY;
    if (!apiKey) throw new AppError("INTERNAL", "GROQ_API_KEY is not configured.");

    const groq = createGroq({ apiKey });
    const model = groq(process.env.GROQ_MODEL || "openai/gpt-oss-120b");

    // One live read for this turn. It uses the same simulator step as the order
    // panel and never advances the order a second time.
    const liveOrder = await readLiveOrder(user);
    // Old tool output can hold an outdated status. Replace it, so the model has
    // no stale status to copy and must use the live block or call track_order.
    const history = pruneStaleOrderOutputs(uiMessages);

    const result = streamText({
      model,
      system: buildSystemPrompt(user, new Date(), liveOrder),
      messages: await convertToModelMessages(history),
      tools: createAgentTools(user, {
        conversationId,
        approved,
        approvalText: latestUserText,
      }),
      stopWhen: stepCountIs(12),
      temperature: 0.2,
      maxRetries: 2,
      onError: ({ error }) => {
        console.error("[chat] stream error", error);
      },
    });

    return result.toUIMessageStreamResponse({
      onError: (error) => (error instanceof Error ? error.message : "The assistant failed to respond."),
    });
  } catch (err) {
    return errorResponse(err);
  }
}
