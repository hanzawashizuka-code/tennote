import Anthropic from "@anthropic-ai/sdk";
import { createClient } from "@/lib/supabase/server";
import { getDailyMessageCount } from "@/actions/coach";
import { COACH_SYSTEM_PROMPT } from "@/lib/anthropic/client";

export const maxDuration = 30;

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

export async function POST(req: Request) {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();

  if (!user) {
    return new Response("Unauthorized", { status: 401 });
  }

  // プラン確認
  const { data: sub } = await (supabase as any)
    .from("subscriptions")
    .select("plan")
    .eq("user_id", user.id)
    .single();

  const plan = sub?.plan ?? "free";

  // Free プランは1日5メッセージ制限
  if (plan === "free") {
    const count = await getDailyMessageCount(user.id);
    if (count >= 5) {
      return new Response(
        JSON.stringify({ error: "本日のメッセージ上限（5回）に達しました。Proプランにアップグレードして無制限に使いましょう。" }),
        { status: 429, headers: { "Content-Type": "application/json" } }
      );
    }
  }

  const { messages } = await req.json();

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      try {
        const response = await anthropic.messages.stream({
          // claude-opus-4-6 から移行。Opus 5.5 は考える処理（thinking）が常にオンで、
          // その分も max_tokens に含まれるため上限に余裕を持たせる。
          // チャットなので effort は low にして応答の速さを優先する（このモデルの既定は medium）。
          model: "claude-opus-5-5",
          max_tokens: 8000,
          output_config: { effort: "low" },
          system: COACH_SYSTEM_PROMPT,
          messages,
        });
        for await (const chunk of response) {
          if (
            chunk.type === "content_block_delta" &&
            chunk.delta.type === "text_delta"
          ) {
            controller.enqueue(encoder.encode(chunk.delta.text));
          }
        }
      } catch (err) {
        // ストリーミング途中のエラーは握りつぶさず、ユーザーに見える形で通知する
        console.error("AIコーチ API エラー:", err);
        controller.enqueue(
          encoder.encode(
            "⚠️ tenコーチに接続できませんでした。しばらくしてからもう一度お試しください。"
          )
        );
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Accel-Buffering": "no",
    },
  });
}
