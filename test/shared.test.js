import { describe, it } from "node:test";
import { expect, eachCase } from "./expect.js";
import { timeOfDay, playNeeds, mindStale, mindLeft, parseVid, clampSpeed, classify, findSkip, mergeRemote, prune, itemFor, projectKv, diffKv, applyKv, feedMessage, descParts, chaptersFrom, chapterAt } from "../shared.js";

describe("parseVid", () => {
  eachCase(it, [
    ["dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10", "dQw4w9WgXcQ"],
    ["https://youtu.be/dQw4w9WgXcQ?si=abc", "dQw4w9WgXcQ"],
    ["https://m.youtube.com/shorts/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["https://music.youtube.com/watch?v=dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["Look at this! https://youtu.be/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
    ["youtube.com/live/dQw4w9WgXcQ", "dQw4w9WgXcQ"],
  ], "finds the id in %s", (input, id) => expect(parseVid(input)).toBe(id));
  eachCase(it, [
    "https://evilyoutube.com/watch?v=dQw4w9WgXcQ",
    "https://example.com/?v=dQw4w9WgXcQ",
    "not a link",
    "",
    "https://www.youtube.com/watch?v=<script>",
  ], "rejects %s", input => expect(parseVid(input)).toBeNull());
});

describe("clampSpeed", () => {
  it("snaps to an offered speed", () => {
    expect(clampSpeed("1.3")).toBe(1.25);
    expect(clampSpeed(16)).toBe(2);
    expect(clampSpeed(0.1)).toBe(1);
    expect(clampSpeed("abc")).toBe(1.25);
  });
});

describe("classify", () => {
  it("treats the last 10% or last 45s as finished", () => {
    expect(classify(540, 600)).toBe("seen");
    expect(classify(560, 1200)).toBe("progress");
    expect(classify(1160, 1200)).toBe("seen");
  });
  it("ignores a peek under 15s and bad numbers", () => {
    expect(classify(10, 600)).toBe("progress");   // a few seconds in counts: resume from there
    expect(classify(3, 600)).toBeNull();          // but not a video that was barely opened
    expect(classify(NaN, 600)).toBeNull();
    expect(classify(10, 0)).toBeNull();
  });
});

describe("findSkip", () => {
  const segs = [[100, 160], [300, 303]];
  it("skips inside a segment, keeping a 3s margin", () => {
    expect(findSkip(segs, 104)).toEqual({ i: 0, to: 157 });
    expect(findSkip(segs, 101)).toBeNull();
  });
  it("ignores segments too short after margins, and ones the user undid", () => {
    expect(findSkip(segs, 301)).toBeNull();
    expect(findSkip(segs, 104, new Set([0]))).toBeNull();
  });
});

describe("mergeRemote", () => {
  it("applies progress, watched and unwatched from other devices", () => {
    const seen = { ccccccccccc: 1 }, progress = { bbbbbbbbbbb: { t: 10, d: 100 } };
    const changed = mergeRemote([
      { v: "aaaaaaaaaaa", t: 0, d: 0, seen: 1, u: 5 },
      { v: "bbbbbbbbbbb", t: 50, d: 100, seen: 0, u: 6 },
      { v: "ccccccccccc", t: 0, d: 0, seen: 0, u: 7 },
    ], seen, progress);
    expect(changed).toBe(true);
    expect(seen).toEqual({ aaaaaaaaaaa: 5 });
    expect(progress).toEqual({ bbbbbbbbbbb: { t: 50, d: 100, at: 6 } });
  });
  it("leaves videos with unsent local changes alone", () => {
    const seen = {}, progress = { aaaaaaaaaaa: { t: 10, d: 100 } };
    expect(mergeRemote([{ v: "aaaaaaaaaaa", seen: 1 }], seen, progress, { aaaaaaaaaaa: 1 })).toBe(false);
    expect(seen).toEqual({});
  });
  it("reports no change when nothing differs", () => {
    const seen = { aaaaaaaaaaa: 3 };
    expect(mergeRemote([{ v: "aaaaaaaaaaa", seen: 1, u: 9 }], seen, {})).toBe(false);
  });
});

describe("prune and itemFor", () => {
  it("keeps the newest entries plus any pinned ids", () => {
    expect(prune({ a: 1, b: 3, c: 2 }, 2)).toEqual({ b: 3, c: 2 });
    expect(Object.keys(prune({ a: 1, b: 3, c: 2 }, 1, new Set(["a"]))).sort()).toEqual(["a", "b"]);
    expect(prune({ a: { at: 5 }, b: { at: 1 } }, 1)).toEqual({ a: { at: 5 } });
  });
  it("describes local state as a sync item", () => {
    expect(itemFor("x", { x: 1 }, {})).toEqual({ v: "x", t: 0, d: 0, seen: 1 });
    expect(itemFor("x", {}, { x: { t: 5, d: 9 } })).toEqual({ v: "x", t: 5, d: 9, seen: 0 });
    expect(itemFor("x", {}, {})).toEqual({ v: "x", t: 0, d: 0, seen: 0 });
  });
});

describe("account sync of channels, links and settings", () => {
  const CH = "UC" + "a".repeat(22), CH2 = "UC" + "b".repeat(22);
  const state = { channels: [{ id: CH, name: "A", tags: ["Science"], added: 1 }], linked: [{ id: "vvvvvvvvvvv", title: "T", at: 5 }], speed: 1.25, skipOn: true };
  it("projects local state to keys and finds what changed since the snapshot", () => {
    const now = projectKv(state);
    expect(Object.keys(now).sort()).toEqual([`ch:${CH}`, "link:vvvvvvvvvvv", "set:skipOn", "set:speed"]);
    const snap = { ...now, [`ch:${CH2}`]: { name: "gone" } };
    snap["set:speed"] = 2;
    expect(diffKv(now, snap).sort()).toEqual([`ch:${CH2}`, "set:speed"]);
    expect(diffKv(now, now)).toEqual([]);
  });
  it("applies server changes: adds, removes and settings, keeping channel order", () => {
    const { state: s, changed } = applyKv(state, [
      { k: `ch:${CH2}`, v: { name: "B", tags: [], added: 0 } },
      { k: "link:vvvvvvvvvvv", v: null },
      { k: "set:speed", v: 9 },
    ]);
    expect(changed).toBe(true);
    expect(s.channels.map(c => c.id)).toEqual([CH2, CH]);
    expect(s.linked).toEqual([]);
    expect(s.speed).toBe(2);
  });
  it("skips keys with unsent local changes and ignores malformed keys", () => {
    const { state: s } = applyKv(state, [{ k: `ch:${CH}`, v: null }, { k: "ch:nope", v: { name: "x" } }], { [`ch:${CH}`]: 1 });
    expect(s.channels.map(c => c.id)).toEqual([CH]);
  });
  it("round-trips: applying a projection gives back the same projection", () => {
    const p = projectKv(state);
    const { state: s } = applyKv({ channels: [], linked: [] }, Object.entries(p).map(([k, v]) => ({ k, v })));
    expect(projectKv(s)).toEqual(p);
  });
});

describe("timeOfDay", () => {
  it("writes minutes after midnight the way people say them", () => {
    expect(timeOfDay(420)).toBe("7am");
    expect(timeOfDay(1170)).toBe("7:30pm");
    expect(timeOfDay(720)).toBe("12pm");
    expect(timeOfDay(5)).toBe("12:05am");
    expect(timeOfDay(1440)).toBe("midnight");
    expect(timeOfDay(0)).toBe("midnight");
  });
});

describe("children's channels in sync", () => {
  it("carries the children's-channel mark both ways", () => {
    const c = { id: "UC" + "a".repeat(22), name: "SciShow Kids", tags: [], kidsOnly: true };
    const kv = projectKv({ channels: [c] });
    expect(kv["ch:" + c.id].kidsOnly).toBe(true);
    const { state } = applyKv({ channels: [] }, [{ k: "ch:" + c.id, v: kv["ch:" + c.id] }]);
    expect(state.channels[0].kidsOnly).toBe(true);
    expect(applyKv({ channels: [] }, [{ k: "ch:" + c.id, v: { name: "X" } }]).state.channels[0].kidsOnly).toBe(false);
  });
});

describe("mindful mode helpers", () => {
  it("playNeeds: the playing time a video still needs, from where you left off, at your speed", () => {
    expect(playNeeds(600, null, false, 1)).toBe(600);
    expect(playNeeds(600, { t: 200 }, false, 1)).toBe(400);
    expect(playNeeds(600, { t: 200 }, true, 1)).toBe(600);      // watched before: starts again from the top
    expect(playNeeds(600, null, false, 1.5)).toBe(400);
    expect(playNeeds(600, { t: 900 }, false, 1)).toBe(0);
    expect(playNeeds(0, null, false, 1)).toBeNull();            // unknown length
    expect(playNeeds(undefined, null, false, 1)).toBeNull();
  });
  it("a session goes stale after an hour away, and counts down to zero (or never, with no limit)", () => {
    const now = 10_000_000;
    expect(mindStale(null, now)).toBe(true);
    expect(mindStale({ at: now - 59 * 60000 }, now)).toBe(false);
    expect(mindStale({ at: now - 61 * 60000 }, now)).toBe(true);
    expect(mindLeft({ budget: 1800, used: 600 })).toBe(1200);
    expect(mindLeft({ budget: 1800, used: 2000 })).toBe(0);
    expect(mindLeft({ budget: null, used: 2000 })).toBe(Infinity);
  });
  it("the mindful setting syncs", () => {
    expect(projectKv({ mindful: true })["set:mindful"]).toBe(true);
    expect(applyKv({}, [{ k: "set:mindful", v: true }]).state.mindful).toBe(true);
  });
  it("the show-watched-videos setting syncs both ways", () => {
    expect(projectKv({ showSeen: true })["set:showSeen"]).toBe(true);
    expect(projectKv({ showSeen: false })["set:showSeen"]).toBe(false);
    expect(applyKv({}, [{ k: "set:showSeen", v: true }]).state.showSeen).toBe(true);
    expect(applyKv({ showSeen: true }, [{ k: "set:showSeen", v: false }]).state.showSeen).toBe(false);
  });
});

describe("feedMessage", () => {
  const fail = (name, code = "error 502") => Object.assign(new Error(`${name} (${code})`), { code });
  it("says nothing when every channel loaded", () => {
    expect(feedMessage([], [], 5)).toBe("");
  });
  it("names up to three channels, without codes", () => {
    const m = feedMessage([fail("Veritasium")], ["Tom Scott"], 10);
    expect(m.soft).toBe(true);
    expect(m.text).toBe("Couldn't check Veritasium and Tom Scott for new videos just now, so you're seeing the last saved ones. GoodTube will try again in a few minutes.");
  });
  it("joins three names with a comma and 'and'", () => {
    expect(feedMessage([fail("A"), fail("B")], ["C"], 9).text.startsWith("Couldn't check A, B and C for")).toBe(true);
    expect(feedMessage([fail("A")], [], 9).text.startsWith("Couldn't check A for")).toBe(true);
  });
  it("counts channels when more than three couldn't be checked", () => {
    const m = feedMessage([fail("A"), fail("B"), fail("C", "skipped"), fail("D")], [], 31);
    expect(m.text.startsWith("Couldn't check 4 channels for new videos")).toBe(true);
    expect(/error|502|429|skipped/.test(m.text)).toBe(false);
  });
  it("says 'any channels' when none could be checked", () => {
    expect(feedMessage([fail("A"), fail("B")], [], 2).text.startsWith("Couldn't check any channels")).toBe(true);
  });
  it("says you're offline when nothing could connect", () => {
    expect(feedMessage([fail("A", "no connection"), fail("B", "no connection")], [], 2).text).toBe("You're offline. Showing your saved videos.");
  });
});

describe("descParts", () => {
  const kinds = d => descParts(d).map(p => p.type === "text" ? p.text : `[${p.type}:${p.url || p.s}]`).join("");
  it("finds links and leaves sentence punctuation outside them", () => {
    expect(kinds("Paper: https://example.com/a?b=1. More (see https://en.wikipedia.org/wiki/Foo_(bar)) end"))
      .toBe("Paper: [link:https://example.com/a?b=1]. More (see [link:https://en.wikipedia.org/wiki/Foo_(bar)]) end");
  });
  it("turns timestamps into seconds", () => {
    expect(kinds("0:00 Intro\n12:34 Part two\n1:02:03 End")).toBe("[time:0] Intro\n[time:754] Part two\n[time:3723] End");
  });
  it("leaves things that only look like times or links as text", () => {
    expect(kinds("at 12:75 or 3:4 or javascript:alert(1) or ftp://x")).toBe("at 12:75 or 3:4 or javascript:alert(1) or ftp://x");
  });
  it("copes with no description", () => {
    expect(descParts("")).toEqual([]);
    expect(descParts(undefined)).toEqual([]);
  });
});

describe("chaptersFrom", () => {
  const desc = "Intro text 1:00 not a chapter\n\nChapters:\n00:00 Can time travel actually work?\n00:41 - The four approaches\n(1:19) The self-consistency principle\n1:02:03 | Bill & Ted\nThanks!";
  it("reads chapters at the start of lines, with their titles", () => {
    expect(chaptersFrom(desc)).toEqual([
      { s: 0, title: "Can time travel actually work?" }, { s: 41, title: "The four approaches" },
      { s: 79, title: "The self-consistency principle" }, { s: 3723, title: "Bill & Ted" },
    ]);
  });
  it("follows YouTube's rules: starts at 0:00, at least three, each at least 10 seconds", () => {
    expect(chaptersFrom("0:05 A\n1:00 B\n2:00 C")).toEqual([]);           // doesn't start at 0:00
    expect(chaptersFrom("0:00 A\n1:00 B")).toEqual([]);                    // only two
    expect(chaptersFrom("0:00 A\n0:05 B\n2:00 C")).toEqual([]);           // a 5-second chapter
    expect(chaptersFrom("0:00 A\n2:00 B\n1:00 C")).toEqual([]);           // out of order
    expect(chaptersFrom("0:00 A\n1:00 B\n2:00 C", 125)).toEqual([]);      // last one only 5 seconds
    expect(chaptersFrom("0:00 A\n1:00 B\n2:00 C", 600).length).toBe(3);
    expect(chaptersFrom("")).toEqual([]);
  });
  it("finds the chapter playing at a time", () => {
    const c = chaptersFrom(desc);
    expect(chapterAt(c, 0).title).toBe("Can time travel actually work?");
    expect(chapterAt(c, 78.9).title).toBe("The four approaches");
    expect(chapterAt(c, 5000).title).toBe("Bill & Ted");
    expect(chapterAt([], 10)).toBe(null);
  });
});
