// 既存の記録の possession（今持っているか）に値をまとめて足す。元に戻せる形で行う。
//
//   試す（書き込まない）:
//     node scripts/set-possession.mjs --where source=Kindle --value digital
//   書き込む（変更の記録と、書き込む前の台帳全体のコピーを --log に残す）:
//     node scripts/set-possession.mjs --where source=Kindle --value digital --apply --log ./possession-kindle.json
//   id の一覧（1行1件）で指定する:
//     node scripts/set-possession.mjs --ids ./shelf-ids.txt --value physical --apply --log ./possession-shelf.json
//   元に戻す（記録した変更だけを戻す。その後に本人が直した記録には触らない）:
//     node scripts/set-possession.mjs --revert ./possession-kindle.json --apply
//
// 台帳は MEDIA_STORE（または --store）。保存は lib/repository.mjs と同じ ETag の条件付き書き込みで、
// 途中で他所から更新されていたら最新を読み直してやり直す（黙って上書きしない）。
// 値は上書きせずに足す（紙の本に digital を足すと ["physical","digital"]）。
// 今の値とぶつかる記録（gone に physical、unknown に何か）は変えない（--overwrite でぶつかる値を外して足す）。
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { POSSESSIONS, recordSchema } from "../lib/schema.mjs";
import { createStore } from "../lib/store.mjs";
import { MediaRepository } from "../lib/repository.mjs";

// "status=owned,source=Kindle" → { status: "owned", source: "Kindle" }（すべて一致したものが対象）
export function parseWhere(s) {
  const out = {};
  for (const part of s.split(",").map((x) => x.trim()).filter(Boolean)) {
    const m = part.match(/^([A-Za-z]+)=(.*)$/);
    if (!m) throw new Error(`--where の形式が不正です: ${part}`);
    out[m[1]] = m[2];
  }
  if (!Object.keys(out).length) throw new Error("--where が空です");
  return out;
}

// value を足したあとの組。足せないとき（今の値とぶつかる）は null。overwrite ならぶつかる値を外して足す
export function addPossession(cur, value, overwrite = false) {
  const base = cur ?? [];
  if (base.includes(value)) return base;
  const clash = (p) =>
    p === "unknown" || value === "unknown" || (value === "physical" && p === "gone") || (value === "gone" && p === "physical");
  if (base.some(clash) && !overwrite) return null;
  return [...base.filter((p) => !clash(p)), value];
}

// 対象を選んで possession に value を足した records と、変更の一覧を返す（純粋関数）。
// 紙と電子の両方を持つことがあるので、上書きではなく足す（["physical"] に digital を足すと ["physical","digital"]）
export function planSet(records, { where, ids, value, overwrite = false, at }) {
  if (!POSSESSIONS.includes(value)) throw new Error(`--value は ${POSSESSIONS.join(" / ")} のどれか: ${value}`);
  const idSet = ids ? new Set(ids) : null;
  const matches = (r) =>
    (idSet ? idSet.has(r.id) : true) &&
    (where ? Object.entries(where).every(([k, v]) => String(r[k] ?? "") === v) : true);
  const changes = [];
  const skipped = [];
  const next = records.map((r) => {
    if (!matches(r)) return r;
    const after = addPossession(r.possession, value, overwrite);
    if (after === r.possession) return r; // もう入っている
    if (after === null) {
      skipped.push({ id: r.id, title: r.title, possession: r.possession });
      return r;
    }
    changes.push({ id: r.id, title: r.title, before: r.possession ?? null, after });
    return recordSchema.parse({ ...r, possession: after, updatedAt: at });
  });
  const missing = idSet ? [...idSet].filter((id) => !records.some((r) => r.id === id)) : [];
  return { records: next, changes, skipped, missing };
}

const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// 記録した変更を戻す。今の値が入れた直後のままのものだけ戻す（あとで本人が直したものは残す）
export function planRevert(records, log, { at }) {
  const byId = new Map(log.changes.map((c) => [c.id, c]));
  const changes = [];
  const kept = [];
  const next = records.map((r) => {
    const c = byId.get(r.id);
    if (!c) return r;
    if (!same(r.possession, c.after)) {
      kept.push({ id: r.id, title: r.title, possession: r.possession ?? null });
      return r;
    }
    const restored = { ...r, updatedAt: at };
    if (c.before === null) delete restored.possession;
    else restored.possession = c.before;
    changes.push({ id: r.id, title: r.title, before: r.possession, after: c.before });
    return recordSchema.parse(restored);
  });
  return { records: next, changes, kept };
}

const summary = (changes) => changes.slice(0, 10).map((c) => `  ${c.id}  ${c.title}`).join("\n");

async function main() {
  const { values } = parseArgs({
    options: {
      store: { type: "string" },
      where: { type: "string" },
      ids: { type: "string" },
      value: { type: "string" },
      overwrite: { type: "boolean", default: false },
      revert: { type: "string" },
      apply: { type: "boolean", default: false },
      log: { type: "string" },
    },
  });
  const uri = values.store ?? process.env.MEDIA_STORE;
  const repo = new MediaRepository(createStore(uri));
  const at = new Date().toISOString();

  if (values.revert) {
    const log = JSON.parse(readFileSync(values.revert, "utf-8"));
    const result = await run(repo, values.apply, (records) => planRevert(records, log, { at }));
    console.error(`戻す: ${result.changes.length}件 / 本人が直していたので残す: ${result.kept.length}件`);
    console.error(summary(result.changes));
    if (!values.apply) console.error("（試しただけ。書き込むには --apply）");
    return;
  }

  if (!values.value || (!values.where && !values.ids)) {
    console.error("usage: node scripts/set-possession.mjs (--where k=v[,k=v] | --ids <file>) --value <possession> [--overwrite] [--apply --log <file>]");
    console.error("       node scripts/set-possession.mjs --revert <log> [--apply]");
    process.exit(2);
  }
  if (values.apply && !values.log) throw new Error("--apply のときは --log <file> を指定してください（元に戻すのに使います）");
  if (values.apply && existsSync(values.log)) throw new Error(`${values.log} は既にあります。別の名前にしてください`);

  const where = values.where ? parseWhere(values.where) : null;
  const ids = values.ids ? readFileSync(values.ids, "utf-8").split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : null;
  let before = null;
  const result = await run(repo, values.apply, (records) => {
    before = records;
    return planSet(records, { where, ids, value: values.value, overwrite: values.overwrite, at });
  });

  console.error(`対象: ${result.changes.length}件 → possession に ${values.value} を足す`);
  console.error(summary(result.changes));
  if (result.skipped.length) console.error(`今の値とぶつかるので変えない: ${result.skipped.length}件（--overwrite でぶつかる値を外して足す）`);
  if (result.missing.length) console.error(`台帳に無い id: ${result.missing.join(", ")}`);
  if (!values.apply) {
    console.error("（試しただけ。書き込むには --apply --log <file>）");
    return;
  }
  writeFileSync(values.log, JSON.stringify({ at, store: uri, value: values.value, where, changes: result.changes }, null, 1) + "\n");
  writeFileSync(`${values.log}.before.json`, JSON.stringify({ version: 1, records: before }, null, 1) + "\n");
  console.error(`書き込みました。変更の記録: ${values.log} / 書き込む前の台帳: ${values.log}.before.json`);
}

// apply=false なら計算だけして保存しない
async function run(repo, apply, plan) {
  if (!apply) return plan(await repo.all());
  return repo.update((records) => {
    const result = plan(records);
    return { records: result.changes.length ? result.records : records, result };
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
