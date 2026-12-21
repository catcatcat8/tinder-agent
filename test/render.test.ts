import { describe, it, expect } from "vitest";
import { renderTurn } from "../src/bot/render.ts";
import { checkMessage } from "../scripts/lib/bot-harness.ts";

const base = { reply: "Ответь коротко <да> & по делу.", incoming_translation: [{ text: "bạn có thích không", ru: "Тебе нравится?" }], memory_updates: [], lessons: [], obsolete_memory: [], reported_sent: [] };

describe("renderTurn", () => {
  it("puts each translation under its bubble and escapes HTML", () => {
    const { html } = renderTurn({ name: "Lina", app: "tinder", added: 2, lastIncoming: "bạn có thích không" }, {
      ...base,
      drafts: [{ label: null, bubbles: ["Probably until Wednesday", "What about you?"], translation_ru: ["Скорее всего, до среды", "А ты?"] }],
    });
    expect(html).toContain("<code>Probably until Wednesday</code>\n↳ <i>Скорее всего, до среды</i>\n<code>What about you?</code>\n↳ <i>А ты?</i>");
    expect(html).toContain("&lt;да&gt; &amp;");
    expect(checkMessage({ id: 1, kind: "message", text: html, html: true, buttons: [] })).toEqual([]);
  });
  it("falls back to one line when counts differ; custom icon", () => {
    const { html } = renderTurn({ name: "Просто болтаем", icon: "💭" }, { ...base, drafts: [{ label: "Вариант", bubbles: ["a", "b"], translation_ru: ["а и б"] }] });
    expect(html.startsWith("💭 <b>Просто болтаем</b>")).toBe(true);
    expect(html).toContain("<code>b</code>\n↳ <i>а и б</i>");
  });
});
