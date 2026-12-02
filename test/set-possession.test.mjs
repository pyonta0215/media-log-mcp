import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { parseWhere, planSet, planRevert } from "../scripts/set-possession.mjs";

const rec = (id, extra) => ({ id, type: "book", title: id, createdAt: "x", updatedAt: "x", ...extra });
const records = [
  rec("bk_1", { status: "owned", source: "Kindle" }),
  rec("bk_2", { status: "owned", source: "Kindle", possession: "gone" }), // 本人が先に直したもの
  rec("bk_3", { status: "done", source: "Kindle" }),
  rec("bk_4", { status: "owned" }),
];

test("--where は全条件が一致したものだけを対象にし、既にある値は上書きしない", () => {
  const p = planSet(records, { where: parseWhere("status=owned,source=Kindle"), value: "digital", at: "t" });
  assert.deepEqual(p.changes, [{ id: "bk_1", title: "bk_1", before: null }]);
  assert.deepEqual(p.skipped.map((s) => s.id), ["bk_2"]);
  assert.equal(p.records[0].possession, "digital");
  assert.equal(p.records[0].updatedAt, "t");
  assert.equal(p.records[1].possession, "gone");
  assert.equal(p.records[2], records[2]); // 対象外はそのまま
  const o = planSet(records, { where: parseWhere("status=owned,source=Kindle"), value: "digital", overwrite: true, at: "t" });
  assert.equal(o.changes.length, 2);
});

test("--ids で指定でき、台帳に無い id は知らせる。知らない値は弾く", () => {
  const p = planSet(records, { ids: ["bk_3", "bk_9"], value: "physical", at: "t" });
  assert.deepEqual(p.changes.map((c) => c.id), ["bk_3"]);
  assert.deepEqual(p.missing, ["bk_9"]);
  assert.throws(() => planSet(records, { ids: ["bk_3"], value: "owned", at: "t" }));
  assert.throws(() => parseWhere("status"));
});

test("revert は入れた値のままのものだけ元に戻し、あとで本人が直したものは残す", () => {
  const set = planSet(records, { where: parseWhere("status=owned"), value: "digital", overwrite: true, at: "t" });
  const log = { value: "digital", changes: set.changes };
  const edited = set.records.map((r) => (r.id === "bk_4" ? { ...r, possession: "physical" } : r));
  const back = planRevert(edited, log, { at: "u" });
  assert.equal("possession" in back.records.find((r) => r.id === "bk_1"), false);
  assert.equal(back.records.find((r) => r.id === "bk_2").possession, "gone"); // 元の値に戻る
  assert.equal(back.records.find((r) => r.id === "bk_4").possession, "physical"); // 本人の修正は残す
  assert.deepEqual(back.kept.map((k) => k.id), ["bk_4"]);
});

test("CLI: 試すだけでは書かず、--apply で書いて記録を残し、--revert で戻る", () => {
  const dir = mkdtempSync(join(tmpdir(), "media-log-pos-"));
  const store = join(dir, "media.json");
  const original = JSON.stringify({ version: 1, records }) + "\n";
  writeFileSync(store, original);
  const cli = (...args) => execFileSync(process.execPath, ["scripts/set-possession.mjs", "--store", store, ...args], { stdio: "pipe" });
  const load = () => JSON.parse(readFileSync(store, "utf-8")).records;

  cli("--where", "status=owned,source=Kindle", "--value", "digital");
  assert.equal(readFileSync(store, "utf-8"), original);

  const log = join(dir, "log.json");
  cli("--where", "status=owned,source=Kindle", "--value", "digital", "--apply", "--log", log);
  assert.equal(load()[0].possession, "digital");
  assert.equal(JSON.parse(readFileSync(log, "utf-8")).changes.length, 1);
  assert.ok(existsSync(`${log}.before.json`));

  cli("--revert", log, "--apply");
  assert.deepEqual(load().map((r) => r.possession), [undefined, "gone", undefined, undefined]);
});
