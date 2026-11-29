import { Bot } from "grammy";
import { upsertUser } from "../database/users.js";
import { registerSupportHandlers } from "../modules/support.js";
import { registerSupportDeliveryHandlers } from "../modules/supportDeliveryQueue.js";
import { registerQuizArenaHandlers } from "../modules/quizArena.js";
import { registerStartHandler } from "../handlers/start.js";
import { registerMainMenuHandlers } from "../handlers/mainMenu.js";
import { registerAdminMenuHandlers } from "../handlers/adminMenu.js";
import { registerSocialHandlers } from "../handlers/socials.js";
import { registerSkillsHandlers } from "../handlers/skills.js";
import { registerBroadcastHandlers } from "../handlers/broadcast.js";
import { registerFallbackHandler } from "../handlers/fallback.js";
import { registerAccountingHandlers } from "../modules/accounting.js";

export function createBot(env, executionCtx) {
  const bot = new Bot(env.BOT_TOKEN);

  bot.use(async (ctx, next) => {
    if (ctx.from) {
      try {
        await upsertUser(env.DB, ctx.from);
      } catch (error) {
        console.error("Database error:", error);
      }
    }
    await next();
  });

  // Capture quiz answers before the support relay can consume the same message.
  registerQuizArenaHandlers(bot, env, executionCtx);

  // Intercept mapped administrator replies before the legacy support relay.
  registerSupportDeliveryHandlers(bot, env);
  registerSupportHandlers(bot, env);
  registerAccountingHandlers(bot, env);
  registerStartHandler(bot, env);
  registerMainMenuHandlers(bot);
  registerAdminMenuHandlers(bot, env);
  registerSocialHandlers(bot);
  registerSkillsHandlers(bot);
  registerBroadcastHandlers(bot, env); // keep before fallback so its stateful flow can intercept messages
  registerFallbackHandler(bot);

  return bot;
}
