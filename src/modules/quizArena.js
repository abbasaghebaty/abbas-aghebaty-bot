import { InlineKeyboard } from "grammy";

const CANCEL_KEYBOARD = new InlineKeyboard().text("لغو مسابقه", "quiz:cancel");

function isAdmin(ctx, env) {
  return String(ctx.from?.id) === String(env.ADMIN_ID);
}

function toPersianDigits(value) {
  return String(value).replace(/[0-9]/g, (digit) => "۰۱۲۳۴۵۶۷۸۹"[Number(digit)]);
}

function sleepUntil(target, clockStart) {
  const remaining = target - (performance.now() - clockStart);
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, remaining)));
}

async function showConfirmation(ctx, env, draft) {
  await env.DB.prepare(
    "UPDATE quiz_arena_drafts SET step = 'confirm' WHERE admin_id = ?"
  ).bind(ctx.from.id).run();

  await ctx.reply(
    "پیش‌نمایش مسابقه\n\nمخاطب: " + draft.target_user_id +
      "\nمدت: " + toPersianDigits(draft.duration_seconds) + " ثانیه" +
      "\nسؤال: " + draft.question +
      "\n\nبرای اجرا آماده‌ای؟",
    {
      reply_markup: new InlineKeyboard()
        .text("شروع مسابقه", "quiz:start")
        .text("لغو", "quiz:cancel"),
    }
  );
}

async function resolveTarget(ctx, env) {
  const message = ctx.message;
  const forwardedUser =
    message.forward_origin?.type === "user"
      ? message.forward_origin.sender_user
      : message.forward_from;

  let userId = null;

  if (forwardedUser?.id) {
    userId = Number(forwardedUser.id);
  } else {
    const value = (message.text || "").trim();
    if (/^\d+$/.test(value)) {
      userId = Number(value);
    } else if (/^@[a-z0-9_]{5,32}$/i.test(value)) {
      const user = await env.DB.prepare(
        "SELECT telegram_id FROM users WHERE lower(username) = ?"
      ).bind(value.slice(1).toLowerCase()).first();
      if (user) userId = Number(user.telegram_id);
    }
  }

  if (!Number.isSafeInteger(userId) || userId <= 0 || userId === Number(env.ADMIN_ID)) {
    return { error: "مخاطب معتبر پیدا نشد. پیام فورواردشده، آیدی عددی یا یوزرنیم ثبت‌شده را بفرست." };
  }

  const knownUser = await env.DB.prepare(
    "SELECT telegram_id FROM users WHERE telegram_id = ?"
  ).bind(userId).first();

  if (!knownUser) {
    return {
      error: "این کاربر هنوز ربات را شروع نکرده است یا در ربات ثبت نشده. ابتدا باید وارد پیوی ربات شود و /start را بزند؛ سپس دوباره مخاطب را معرفی کن.",
    };
  }

  return { userId };
}

async function finishAndReport(api, env, sessionId, session) {
  const { results = [] } = await env.DB.prepare(
    "SELECT body, received_at_ms, is_on_time FROM quiz_arena_responses WHERE session_id = ? ORDER BY received_at_ms ASC LIMIT 30"
  ).bind(sessionId).all();

  const onTime = results.filter((item) => Number(item.is_on_time) === 1);
  const first = onTime[0];
  const elapsed = first
    ? Math.max(0, (Number(first.received_at_ms) - Number(session.started_at_ms)) / 1000)
    : null;

  let report = "🏁 مسابقه تمام شد.\n\nمخاطب: " + session.target_user_id +
    "\nسؤال: " + session.question +
    "\nپاسخ‌های دریافت‌شده: " + results.length +
    "\nپاسخ در مهلت: " + onTime.length;

  if (elapsed !== null) report += "\nاولین پاسخ پس از: " + elapsed.toFixed(2) + " ثانیه";

  if (results.length) {
    report += "\n\nپاسخ‌ها:";
    for (const [index, item] of results.entries()) {
      const label = Number(item.is_on_time) === 1 ? "در مهلت" : "دیرهنگام";
      report += "\n" + (index + 1) + ") [" + label + "] " + String(item.body || "").slice(0, 350);
      if (report.length > 3500) {
        report += "\n…";
        break;
      }
    }
  } else {
    report += "\nهیچ پاسخی دریافت نشد.";
  }

  await api.sendMessage(Number(env.ADMIN_ID), report);
}

async function runCountdown(api, env, sessionId, session, startMono) {
  const clockStart = startMono;
  try {
    const questionSendStartedAt = performance.now();
    const questionMessage = await api.sendMessage(
      Number(session.target_user_id),
      "❓ سؤال مسابقه:\n\n" + session.question
    );

    await env.DB.prepare(
      "UPDATE quiz_arena_sessions SET question_message_id = ? WHERE id = ?"
    ).bind(questionMessage.message_id, sessionId).run();

    let lastSendStartedAt = questionSendStartedAt;
    for (let second = 1; second <= Number(session.duration_seconds); second++) {
      await sleepUntil(second * 1000, clockStart);
      const now = performance.now();
      const elapsed = now - clockStart;
      const lateBy = elapsed - second * 1000;

      // Never burst missed ticks after a slow Telegram response; keep the absolute deadline.
      if (lateBy > 350 || now - lastSendStartedAt < 900) {
        console.warn("Quiz countdown tick skipped to preserve timing:", second, { lateBy });
        continue;
      }

      lastSendStartedAt = now;
      try {
        await api.sendMessage(Number(session.target_user_id), toPersianDigits(second));
      } catch (error) {
        console.error("Quiz countdown message failed:", second, error?.description ?? error);
      }
    }

    const finishedAt = Number(session.started_at_ms) + Number(session.duration_seconds) * 1000;
    await env.DB.prepare(
      "UPDATE quiz_arena_sessions SET status = 'completed', finished_at_ms = ? WHERE id = ? AND status = 'running'"
    ).bind(finishedAt, sessionId).run();

    // The final notice follows the last countdown message by one safe chat interval.
    await sleepUntil((Number(session.duration_seconds) + 1) * 1000, clockStart);
    try {
      await api.sendMessage(Number(session.target_user_id), "⏰ زمان تمام شد!");
    } catch (error) {
      console.error("Quiz end notice failed:", error?.description ?? error);
    }

    await finishAndReport(api, env, sessionId, session);
  } catch (error) {
    console.error("Quiz session failed:", error?.description ?? error);
    await env.DB.prepare(
      "UPDATE quiz_arena_sessions SET status = 'failed', finished_at_ms = ? WHERE id = ? AND status = 'running'"
    ).bind(Date.now(), sessionId).run();
    try {
      await api.sendMessage(
        Number(env.ADMIN_ID),
        "اجرای مسابقه ناموفق بود. ممکن است مخاطب ربات را شروع نکرده باشد یا ارسال پیام توسط تلگرام رد شده باشد.\nجزئیات: " +
          String(error?.description ?? error?.message ?? error).slice(0, 500)
      );
    } catch (notifyError) {
      console.error("Quiz failure notification failed:", notifyError);
    }
  }
}

export function registerQuizArenaHandlers(bot, env, executionCtx) {
  bot.hears("کوییز سریع", async (ctx) => {
    if (!isAdmin(ctx, env)) return;

    // Clear abandoned non-sending admin input flows so they cannot consume quiz setup messages.
    await env.DB.prepare(
      "DELETE FROM user_states WHERE telegram_id = ? AND state != 'admin_broadcast_sending'"
    ).bind(ctx.from.id).run();

    await env.DB.prepare(
      "INSERT INTO quiz_arena_drafts (admin_id, step, created_at_ms) VALUES (?, 'target', ?) ON CONFLICT(admin_id) DO UPDATE SET step = 'target', target_user_id = NULL, question = NULL, duration_seconds = NULL, created_at_ms = excluded.created_at_ms"
    ).bind(ctx.from.id, Date.now()).run();

    await ctx.reply(
      "🎯 مخاطب مسابقه را مشخص کن. یکی از این روش‌ها را بفرست:\n\n۱. یک پیام از مخاطب را فوروارد کن.\n۲. آیدی عددی تلگرام را بفرست.\n۳. یوزرنیم ثبت‌شده مثل @username را بفرست.\n\nنکته: مخاطب باید قبلاً ربات را با /start فعال کرده باشد.",
      { reply_markup: CANCEL_KEYBOARD }
    );
  });

  bot.callbackQuery("quiz:cancel", async (ctx) => {
    if (!isAdmin(ctx, env)) {
      await ctx.answerCallbackQuery({ text: "دسترسی ندارید." });
      return;
    }
    await env.DB.prepare("DELETE FROM quiz_arena_drafts WHERE admin_id = ?")
      .bind(ctx.from.id).run();
    await ctx.answerCallbackQuery({ text: "تنظیم مسابقه لغو شد." });
    await ctx.editMessageText("تنظیم مسابقه لغو شد.");
  });

  bot.callbackQuery(/^quiz:duration:(\d+)$/, async (ctx) => {
    if (!isAdmin(ctx, env)) {
      await ctx.answerCallbackQuery({ text: "دسترسی ندارید." });
      return;
    }
    const duration = Number(ctx.match[1]);
    if (duration < 1 || duration > 20) {
      await ctx.answerCallbackQuery({ text: "زمان معتبر نیست." });
      return;
    }
    const draft = await env.DB.prepare(
      "SELECT target_user_id, question FROM quiz_arena_drafts WHERE admin_id = ? AND step = 'duration'"
    ).bind(ctx.from.id).first();
    if (!draft) {
      await ctx.answerCallbackQuery({ text: "تنظیم مسابقه پیدا نشد." });
      return;
    }
    await env.DB.prepare(
      "UPDATE quiz_arena_drafts SET duration_seconds = ?, step = 'confirm' WHERE admin_id = ?"
    ).bind(duration, ctx.from.id).run();
    await ctx.answerCallbackQuery({ text: "زمان ثبت شد." });
    await showConfirmation(ctx, env, { ...draft, duration_seconds: duration });
  });

  bot.callbackQuery("quiz:start", async (ctx) => {
    if (!isAdmin(ctx, env)) {
      await ctx.answerCallbackQuery({ text: "دسترسی ندارید." });
      return;
    }
    if (!executionCtx?.waitUntil) {
      await ctx.answerCallbackQuery({ text: "اجرای زمان‌بندی‌شده در این محیط در دسترس نیست.", show_alert: true });
      return;
    }

    const draft = await env.DB.prepare(
      "SELECT target_user_id, question, duration_seconds FROM quiz_arena_drafts WHERE admin_id = ? AND step = 'confirm'"
    ).bind(ctx.from.id).first();

    if (!draft?.target_user_id || !draft.question || !draft.duration_seconds) {
      await ctx.answerCallbackQuery({ text: "تنظیمات مسابقه کامل نیست.", show_alert: true });
      return;
    }

    const active = await env.DB.prepare(
      "SELECT id FROM quiz_arena_sessions WHERE admin_id = ? AND status = 'running' LIMIT 1"
    ).bind(ctx.from.id).first();
    if (active) {
      await ctx.answerCallbackQuery({ text: "یک مسابقه هنوز در حال اجراست.", show_alert: true });
      return;
    }

    const startedAt = Date.now();
    const startMono = performance.now();
    const sessionId = crypto.randomUUID();
    const session = {
      admin_id: Number(ctx.from.id),
      target_user_id: Number(draft.target_user_id),
      question: draft.question,
      duration_seconds: Number(draft.duration_seconds),
      started_at_ms: startedAt,
    };

    try {
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO quiz_arena_sessions (id, admin_id, target_user_id, question, duration_seconds, status, started_at_ms, deadline_at_ms) VALUES (?, ?, ?, ?, ?, 'running', ?, ?)"
        ).bind(
          sessionId,
          session.admin_id,
          session.target_user_id,
          session.question,
          session.duration_seconds,
          startedAt,
          startedAt + session.duration_seconds * 1000
        ),
        env.DB.prepare("DELETE FROM quiz_arena_drafts WHERE admin_id = ?").bind(ctx.from.id),
      ]);
    } catch (error) {
      await ctx.answerCallbackQuery({ text: "مسابقه دیگری در حال اجراست یا ثبت اطلاعات ناموفق بود.", show_alert: true });
      console.error("Quiz session creation failed:", error);
      return;
    }

    executionCtx.waitUntil(runCountdown(ctx.api, env, sessionId, session, startMono));
    await ctx.answerCallbackQuery({ text: "مسابقه شروع شد." });
    await ctx.editMessageText(
      "مسابقه شروع شد. زمان پایان از لحظه فشردن دکمه محاسبه می‌شود.\n\nمخاطب: " +
        session.target_user_id + "\nمدت: " + toPersianDigits(session.duration_seconds) + " ثانیه"
    );
  });

  bot.on("message", async (ctx, next) => {
    if (isAdmin(ctx, env) && ctx.chat?.type === "private" && ctx.message && !ctx.message.text?.startsWith("/")) {
      const draft = await env.DB.prepare(
        "SELECT step, target_user_id, question FROM quiz_arena_drafts WHERE admin_id = ?"
      ).bind(ctx.from.id).first();

      if (draft?.step === "target") {
        const target = await resolveTarget(ctx, env);
        if (target.error) {
          await ctx.reply(target.error, { reply_markup: CANCEL_KEYBOARD });
          return;
        }
        await env.DB.prepare(
          "UPDATE quiz_arena_drafts SET target_user_id = ?, step = 'question' WHERE admin_id = ?"
        ).bind(target.userId, ctx.from.id).run();
        await ctx.reply("مخاطب ثبت شد. حالا متن سؤال را بفرست.", { reply_markup: CANCEL_KEYBOARD });
        return;
      }

      if (draft?.step === "question") {
        const question = (ctx.message.text || ctx.message.caption || "").trim();
        if (!question) {
          await ctx.reply("لطفاً متن سؤال را به‌صورت پیام متنی بفرست.");
          return;
        }
        await env.DB.prepare(
          "UPDATE quiz_arena_drafts SET question = ?, step = 'duration' WHERE admin_id = ?"
        ).bind(question.slice(0, 3000), ctx.from.id).run();
        await ctx.reply(
          "مدت زمان پاسخ‌گویی را به ثانیه بفرست یا یکی از گزینه‌ها را انتخاب کن. حداکثر این نسخه ۲۰ ثانیه است.",
          {
            reply_markup: new InlineKeyboard()
              .text("۵ ثانیه", "quiz:duration:5")
              .text("۱۰ ثانیه", "quiz:duration:10")
              .row()
              .text("۱۵ ثانیه", "quiz:duration:15")
              .text("۲۰ ثانیه", "quiz:duration:20")
              .row()
              .text("لغو", "quiz:cancel"),
          }
        );
        return;
      }

      if (draft?.step === "duration") {
        const duration = Number((ctx.message.text || "").trim());
        if (!Number.isInteger(duration) || duration < 1 || duration > 20) {
          await ctx.reply("یک عدد صحیح بین ۱ تا ۲۰ ثانیه بفرست.");
          return;
        }
        const updated = { target_user_id: draft.target_user_id, question: draft.question, duration_seconds: duration };
        await env.DB.prepare(
          "UPDATE quiz_arena_drafts SET duration_seconds = ?, step = 'confirm' WHERE admin_id = ?"
        ).bind(duration, ctx.from.id).run();
        await showConfirmation(ctx, env, updated);
        return;
      }
    }

    if (!isAdmin(ctx, env) && ctx.from) {
      const now = Date.now();
      const session = await env.DB.prepare(
        "SELECT id, deadline_at_ms, started_at_ms FROM quiz_arena_sessions WHERE target_user_id = ? AND status = 'running' AND question_message_id IS NOT NULL ORDER BY started_at_ms DESC LIMIT 1"
      ).bind(ctx.from.id).first();

      if (session) {
        const body = ctx.message.text || ctx.message.caption || "[پیام غیرمتنی]";
        const isOnTime = now <= Number(session.deadline_at_ms) ? 1 : 0;
        await env.DB.prepare(
          "INSERT INTO quiz_arena_responses (session_id, body, received_at_ms, is_on_time) VALUES (?, ?, ?, ?)"
        ).bind(session.id, String(body).slice(0, 4000), now, isOnTime).run();
        await env.DB.prepare(
          "UPDATE quiz_arena_sessions SET response_count = response_count + 1 WHERE id = ? AND status = 'running'"
        ).bind(session.id).run();
      }
    }

    return next();
  });
}
