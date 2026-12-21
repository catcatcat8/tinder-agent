import { describe, it, expect } from "vitest";
import { nameKey, nameScore } from "../src/core/names.ts";

describe("name matching", () => {
  it("same name across scripts and spellings", () => {
    for (const [a, b] of [["Daria", "дарья"], ["Daria", "Darya"], ["Olivia", "оливия"], ["Hsiao", "сяо"], ["Lina", "лина"], ["Alina", "АЛИНА"], ["Julia", "Юлия"], ["Thao", "Тхао"], ["Phuong", "Фуонг"]] as const)
      expect(nameScore(a, b), `${a} ~ ${b}`).toBe(2);
  });
  it("Russian case endings", () => {
    for (const [a, b] of [["Daria", "дарьей"], ["Daria", "дарью"], ["Olivia", "оливией"], ["Alina", "алину"], ["Lina", "лине"]] as const)
      expect(nameScore(a, b), `${a} ~ ${b}`).toBe(2);
  });
  it("longer form and typos", () => {
    expect(nameScore("Phuong Anh", "Phuong Anh Tran")).toBe(2);
    expect(nameScore("Valerie", "Valeria")).toBe(1);
    expect(nameScore("Olivia", "Ollivia")).toBe(2); // doubles collapse
    expect(nameScore("Alina", "Alana")).toBe(1);
  });
  it("different names do not match for sure", () => {
    expect(nameScore("Lina", "Лиза")).toBe(1); // a typo-level match only: must be confirmed
    expect(nameScore("Lina", "Daria")).toBe(0);
    expect(nameScore("Hsiao", "Siamak")).toBe(0);
    expect(nameScore("Su", "Sun")).toBe(0);
    expect(nameScore("Anna", "Anastasia")).toBe(1); // half-typed at most, never sure
    expect(nameScore("Daria", "Dar")).toBe(1);
  });
  it("emoji-only names compare raw", () => {
    expect(nameKey("🧋")).toBe("");
    expect(nameScore("🧋", "🧋")).toBe(2);
    expect(nameScore("🧋", "x")).toBe(0);
  });
});
