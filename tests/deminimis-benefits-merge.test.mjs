import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

/**
 * 10 Dec 2026: the De Minimis benefit names moved from Reference Table > Generic Information > De Minimis Benefit
 * into Core > Statutory Tables > De Minimis (a Benefits tab beside the threshold versions).
 */
const store = new Map();
globalThis.localStorage = {
  getItem: key => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: key => store.delete(key),
  clear: () => store.clear(),
  key: index => [...store.keys()][index] ?? null,
  get length() { return store.size; },
};

const {
  DE_MINIMIS_BENEFIT_NAMES, DE_MINIMIS_BENEFITS_KEY, benefitNameProblem, deleteDeMinimisBenefit,
  deMinimisBenefitNames, deMinimisBenefitUsage, readDeMinimisBenefits, saveDeMinimisBenefit,
} = await import("../src/deMinimisBenefits.js");
const { STATUTORY_STORAGE_KEY, deMinimisSplit, readStatutoryData } = await import("../src/statutoryService.js");
const { seedStatutoryData } = await import("../src/statutorySchedules.js");

const read = path => readFileSync(new URL(path, import.meta.url), "utf8");
test.beforeEach(() => localStorage.clear());

test("with nothing saved, the list is the Annex A benefits, and it is saved under its own key", () => {
  assert.deepEqual(deMinimisBenefitNames(), [...DE_MINIMIS_BENEFIT_NAMES]);
  assert.ok(localStorage.getItem(DE_MINIMIS_BENEFITS_KEY), "the first read saves the list");
});

test("saved names of the retired reference table are carried over, inactive ones left out, Annex A gaps filled", () => {
  localStorage.setItem("atlas-reference-tables-v4", JSON.stringify([
    { id: "currency", rows: [{ id: 1, code: "PHP" }] },
    { id: "de-minimis-benefits", rows: [
      { id: "a", name: "Rice Subsidy" },
      { id: "b", name: "Gym Allowance", status: "Active" },
      { id: "c", name: "Old Benefit", status: "Inactive" },
      { id: "d", name: "rice subsidy" },
    ] },
  ]));
  const names = deMinimisBenefitNames();
  assert.equal(names[0], "Rice Subsidy");
  assert.equal(names[1], "Gym Allowance");
  assert.ok(!names.includes("Old Benefit"));
  assert.equal(names.filter(name => name.toLowerCase() === "rice subsidy").length, 1, "no duplicate names");
  DE_MINIMIS_BENEFIT_NAMES.forEach(name => assert.ok(names.includes(name), `${name} is kept`));
  // Once saved, the new list wins over the old reference store.
  localStorage.setItem("atlas-reference-tables-v4", "[]");
  assert.ok(deMinimisBenefitNames().includes("Gym Allowance"));
});

test("Atlas's name checks: required, at most 100 characters, unique regardless of case", () => {
  const rows = readDeMinimisBenefits();
  assert.equal(benefitNameProblem("  ", rows), "Name is required");
  assert.match(benefitNameProblem("x".repeat(101), rows), /at most 100/);
  assert.equal(benefitNameProblem("RICE SUBSIDY", rows), "Name already exists");
  assert.equal(benefitNameProblem("Rice Subsidy", rows, rows[0].id), "", "a row may keep its own name");
  assert.equal(saveDeMinimisBenefit({ name: "laundry allowance" }).error, "Name already exists");
});

test("adding a benefit makes it a Benefit Name choice", () => {
  const result = saveDeMinimisBenefit({ name: "  Gym Allowance " });
  assert.ok(!result.error);
  assert.equal(result.rows.at(-1).name, "Gym Allowance");
  assert.ok(deMinimisBenefitNames().includes("Gym Allowance"));
  assert.notEqual(result.rows.at(-1).id, result.rows.at(-2).id);
});

test("renaming a benefit carries the name to the threshold versions, earnings and employee entries, and payroll still finds the ceiling", () => {
  localStorage.setItem(STATUTORY_STORAGE_KEY, JSON.stringify(seedStatutoryData()));
  localStorage.setItem("atlas-service-earnings:abc", JSON.stringify([{ name: "Rice", classification: "De Minimis", deMinimisBenefit: "Rice Subsidy" }]));
  localStorage.setItem("atlas-employee-payroll-data-v4", JSON.stringify({ "EMP-1": { earnings: [{ deMinimisBenefit: "Rice Subsidy", amount: 1000 }] } }));
  const before = deMinimisSplit("Rice Subsidy", 999999, 0, "2026-06-30");
  const row = readDeMinimisBenefits().find(item => item.name === "Rice Subsidy");
  const result = saveDeMinimisBenefit({ id: row.id, name: "Rice Allowance" });
  assert.equal(result.renamedFrom, "Rice Subsidy");
  assert.ok(result.carried > 0);
  assert.ok(readStatutoryData().deMinimis.every(version => !version.rows.some(item => item.benefitName === "Rice Subsidy")));
  assert.equal(JSON.parse(localStorage.getItem("atlas-service-earnings:abc"))[0].deMinimisBenefit, "Rice Allowance");
  assert.equal(JSON.parse(localStorage.getItem("atlas-employee-payroll-data-v4"))["EMP-1"].earnings[0].deMinimisBenefit, "Rice Allowance");
  const after = deMinimisSplit("Rice Allowance", 999999, 0, "2026-06-30");
  assert.equal(after.rule.name, "Rice Allowance");
  assert.deepEqual({ ...after, rule: { ...after.rule, name: "" } }, { ...before, rule: { ...before.rule, name: "" } }, "the threshold lookup works under the new name");
});

test("a benefit used by a threshold version or an earning cannot be deleted; an unused one can", () => {
  localStorage.setItem(STATUTORY_STORAGE_KEY, JSON.stringify(seedStatutoryData()));
  const used = readDeMinimisBenefits().find(item => item.name === "Laundry Allowance");
  assert.ok(deMinimisBenefitUsage("Laundry Allowance").versions.length > 0);
  assert.match(deleteDeMinimisBenefit(used.id).error, /Laundry Allowance is used by threshold version DMN-/);
  const added = saveDeMinimisBenefit({ name: "Gym Allowance" }).rows.at(-1);
  localStorage.setItem("atlas-service-earnings:abc", JSON.stringify([{ name: "Gym", classification: "De Minimis", deMinimisBenefit: "Gym Allowance" }]));
  assert.match(deleteDeMinimisBenefit(added.id).error, /the earning Gym/);
  localStorage.removeItem("atlas-service-earnings:abc");
  const result = deleteDeMinimisBenefit(added.id);
  assert.ok(!result.error);
  assert.ok(!deMinimisBenefitNames().includes("Gym Allowance"));
});

test("the reference table is retired and the Statutory Table's De Minimis screen owns the list, P&A-only writes", () => {
  const reference = read("../src/ReferenceTables.jsx");
  assert.match(reference, /RETIRED_TABLES = new Set\([^)]*'de-minimis-benefits'/);
  assert.doesNotMatch(reference, /\{ id: 'de-minimis-benefits'/, "no seed row for the retired table");
  assert.match(reference, /function loadTables\(\) \{\s*\/\/[^\n]*\n\s*readDeMinimisBenefits\(\);/, "saved names are carried before the reference store is rewritten");
  const screen = read("../src/StatutoryTables.jsx");
  assert.doesNotMatch(screen, /referenceRows\('de-minimis-benefits'\)/);
  assert.match(screen, /from '\.\/deMinimisBenefits\.js'/);
  // 10 Dec 2026, later: no Benefits tab and no separate in-effect list. Benefit Name is typed on the threshold row.
  assert.doesNotMatch(screen, /DeMinimisBenefitsPanel|Benefits<\/button>|DeMinimisInEffect/);
  const services = read("../src/serviceModules.jsx");
  // Earning Configuration lists the benefits of the saved version in effect, not the built-in seed.
  assert.match(services, /deMinimisBenefits = \(\) => \{ const version = deMinimisVersionNow\(\)/);
  assert.match(services, /effectiveVersion\('deMinimis', new Date\(\)/);
});
