import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseWhere, planSet, planRevert, addPossession } from "../scripts/set-possession.mjs";

const rec = (id, extra) => ({ id, type: "book", title: id, createdAt: "x", updatedAt: "x", ...extra });
const records = [
  rec("bk_1", { status: "owned", source: "Kindle" }),
  rec("bk_2", { status: "done", source: "Kindle", possession: ["physical"] }), // 紙も持っている
  rec("bk_3", { status: "done", source: "Kindle", possession: ["unknown"] }),
  rec("bk_4", { status: "owned" }),
];

test("値は上書きせずに足し、ぶつかる組は --overwrite のときだけ置き換える", () => {
  assert.deepEqual(addPossession(undefined, "digital"), ["digital"]);
  assert.deepEqual(addPossession(["physical"], "digital"), ["physical", "digital"]);
  const same = ["digital"];
  assert.equal(addPossession(same, "digital"), same);
  assert.equal(addPossession(["gone", "digital"], "physical"), null);
  assert.deepEqual(addPossession(["gone", "digital"], "physical", true), ["digital", "physical"]);
  assert.equal(addPossession(["unknown"], "physical"), null);
  assert.deepEqual(addPossession(["unknown"], "physical", true), ["physical"]);
});

test("--where は全条件が一致したものだけを対象にし、紙の本には digital を足す", () => {
  const p = planSet(records, { where: parseWhere("source=Kindle"), value: "digital", at: "t" });
  assert.deepEqual(p.changes, [
    { id: "bk_1", title: "bk_1", before: null, after: ["digital"] },
    { id: "bk_2", title: "bk_2", before: ["physical"], after: ["physical", "digital"] },
  ]);
  assert.deepEqual(p.skipped.map((s) => s.id), ["bk_3"]);
  assert.equal(p.records[0].updatedAt, "t");
  assert.equal(p.records[3], records[3]); // 対象外はそのまま
});

test("--ids で指定でき、台帳に無い id は知らせる。知らない値は弾く", () => {
  const p = planSet(records, { ids: ["bk_1", "bk_9"], value: "physical", at: "t" });
  assert.deepEqual(p.changes.map((c) => c.id), ["bk_1"]);
  assert.deepEqual(p.missing, ["bk_9"]);
  assert.throws(() => planSet(records, { ids: ["bk_1"], value: "owned", at: "t" }));
  assert.throws(() => parseWhere("status"));
});

test("revert は入れた直後のままのものだけ元に戻し、あとで本人が直したものは残す", () => {
  const set = planSet(records, { where: parseWhere("source=Kindle"), value: "digital", at: "t" });
  const log = { value: "digital", changes: set.changes };
  const edited = set.records.map((r) => (r.id === "bk_1" ? { ...r, possession: ["gone", "digital"] } : r));
  const back = planRevert(edited, log, { at: "u" });
  assert.deepEqual(back.records.find((r) => r.id === "bk_1").possession, ["gone", "digital"]); // 本人の修正は残す
  assert.deepEqual(back.records.find((r) => r.id === "bk_2").possession, ["physical"]); // 元の値に戻る
  assert.deepEqual(back.kept.map((k) => k.id), ["bk_1"]);
});

test("CLI: 試すだけでは書かず、--apply で書いて記録を残し、--revert で戻る", () => {
  const dir = mkdtempSync(join(tmpdir(), "media-log-pos-"));
  const store = join(dir, "media.json");
  const original = JSON.stringify({ version: 1, records }) + "\n";
  writeFileSync(store, original);
  const cli = (...args) => execFileSync(process.execPath, ["scripts/set-possession.mjs", "--store", store, ...args], { stdio: "pipe" });
  const load = () => JSON.parse(readFileSync(store, "utf-8")).records;

  cli("--where", "source=Kindle", "--value", "digital");
  assert.equal(readFileSync(store, "utf-8"), original);

  const log = join(dir, "log.json");
  cli("--where", "source=Kindle", "--value", "digital", "--apply", "--log", log);
  assert.deepEqual(load().map((r) => r.possession), [["digital"], ["physical", "digital"], ["unknown"], undefined]);
  assert.equal(JSON.parse(readFileSync(log, "utf-8")).changes.length, 2);
  assert.ok(existsSync(`${log}.before.json`));

  cli("--revert", log, "--apply");
  assert.deepEqual(load().map((r) => r.possession), [undefined, ["physical"], ["unknown"], undefined]);
});
