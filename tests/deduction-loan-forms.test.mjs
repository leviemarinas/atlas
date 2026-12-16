// 11 Dec 2026: Deduction and Company Loan Configuration steps, and the Masterfile Fixed Deductions and Loans forms.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const services = readFileSync(new URL('../src/serviceModules.jsx', import.meta.url), 'utf8');
const masterfile = readFileSync(new URL('../src/EmployeeMasterfile.jsx', import.meta.url), 'utf8');
const bridge = readFileSync(new URL('../src/employeePayrollBridge.js', import.meta.url), 'utf8');
const block = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start)));

test('Deductions and Company Loans map the formula on Step 2 and end with the optional GL fields and Status', () => {
  assert.match(services, /if \(def\.bindingStep === 2\)/);
  assert.match(services, /steps: \[first, \{ title: 'Computation Mapping', fields: bindingFields \}/);
  const deductions = block(services, "  deductions: {", "  loans: {");
  assert.match(deductions, /bindingStep: 2/);
  assert.doesNotMatch(deductions, /key: 'glBreakdown'[^\n]*required: true/);
  assert.match(deductions, /key: 'remarks', label: 'Remarks', type: 'textarea'/);
  const loans = block(services, "  loans: {", "  allowances: {");
  assert.match(loans, /bindingStep: 2/);
  assert.match(loans, /placeholder: 'CML - 00001', suggest: \(\{ companyId \}\) => nextCompanyLoanCode\(companyId\)/);
  for (const key of ['principal', 'interest', 'terms', 'interestAmount', 'amortization']) assert.doesNotMatch(loans, new RegExp(`\\{ key: '${key}'`), key);
  assert.match(loans, /key: 'glBreakdown'.*\n.*key: 'glName'.*\n.*key: 'subGlName'/);
  assert.match(loans, /finalFields: \[\n.*key: 'status'.*\n.*\n.*key: 'holdDate'.*\n.*key: 'effectiveStatus'/);
  assert.match(services, /const prefix = 'CML - ';/);
});

test('Fixed Deductions: Date Created, Code - Name picker, Deduction Type, the amounts, then the dates', () => {
  const section = block(masterfile, "key: 'deductions', title: 'Fixed Deductions'", "key: 'loans', title: 'Loans'");
  const order = ['dateCreated', 'name', 'type', 'amount', 'principal', 'interestRate', 'total', 'count', 'accumulatedManual', 'accumulated', 'balance', 'effectiveDate', 'startDate', 'endDate', 'dateGranted', 'holdDate'];
  const fields = section.slice(section.indexOf('fields: ['));
  const at = key => fields.indexOf(`['${key}', `);
  order.forEach(key => assert.ok(at(key) >= 0, key));
  order.slice(1).forEach((key, index) => assert.ok(at(key) > at(order[index]), `${key} after ${order[index]}`));
  assert.match(fields, /\['name', 'Deduction Name', 'deductionpick'\]/);
  assert.match(fields, /\['startDate', 'Start', 'monthyear'\]/);
  assert.match(fields, /\['accumulated', 'Accumulated Payment \(Computed\)', 'computed'\]/);
  assert.match(masterfile, /if \(section\.key === 'deductions' && source\?\.type\) draft = \{ \.\.\.draft, type: source\.type \}/);
  assert.match(masterfile, /deductions: \['principal', 'count', 'total', 'dateGranted'\]/);
  assert.match(bridge, /- number\(row\.accumulated\) - number\(row\.accumulatedManual\)/);
});

test('Loans: Loan Name picker, Reference Number up, no Description, Effectivity Date and Start', () => {
  const section = block(masterfile, "key: 'loans', title: 'Loans'", "rows: [{ dateCreated: '01/01/2026', loanSource: 'Government Loan'");
  const fields = section.slice(section.indexOf('fields: ['));
  const at = key => fields.indexOf(`['${key}', `);
  const order = ['dateCreated', 'loanSource', 'payItem', 'reference', 'amount', 'principal', 'interestRate', 'interest', 'terms', 'totalLoan', 'accumulatedManual', 'accumulatedComputed', 'balance', 'effectiveDate', 'dateGranted', 'startDate', 'endDate'];
  order.forEach(key => assert.ok(at(key) >= 0, key));
  order.slice(1).forEach((key, index) => assert.ok(at(key) > at(order[index]), `${key} after ${order[index]}`));
  assert.equal(at('description'), -1);
  assert.match(fields, /\['payItem', 'Loan Name', 'loanpick'/);
  assert.match(fields, /\['startDate', 'Start', 'monthyear'\]/);
  assert.match(masterfile, /if \(key === 'accumulatedManual'\) \{\n\s*const places = readPayrollRounding\(\)\[/);
});

test('Standard Computation Library: Company assignment is a list with Add, View, Edit and Delete, and the assign checkbox is the first column (11 Dec 2026)', () => {
  const admin = readFileSync(new URL('../src/StandardComputationAdmin.jsx', import.meta.url), 'utf8');
  assert.match(admin, />Company assignment<\/button>/);
  // 17 Dec 2026: Replaces Built-in joins the list; the dialog has Employee Group and Effectivity Date, without Subgroup, Start, End, Owner or Payroll usage.
  assert.match(admin, /<th>Formula Code<\/th><th>Formula Name<\/th><th>Replaces Built-in<\/th><th>Companies Assigned<\/th><th>Action<\/th>/);
  assert.match(admin, /<th>Company<\/th><th>Status in company<\/th><th>Employee Group<\/th><th>Effectivity Date<\/th><\/tr>/);
  assert.doesNotMatch(admin, /<th>History<\/th>/);
  assert.doesNotMatch(admin, /<th>Subgroup<\/th>|<th>Owner<\/th><th>Payroll usage<\/th>|<th>Start<\/th><th>End<\/th>|placeholder="P&A owner"/);
  assert.match(admin, /function AssignmentModal\(/);
  assert.match(admin, /aria-label={`Delete the company assignment of \$\{item\.code\}`}/);
  assert.match(admin, /<th className="select-column">\{clientSpecific \|\| readOnly \? null : <input type="checkbox"/);
  assert.match(admin, /<\/th>\r?\n\s*<th>Company<\/th><th>Status in company<\/th>/);
  assert.doesNotMatch(admin, /Assign to every company<\/button>|Withdraw where unused<\/button>|ApplicabilityModal/);
});

test('Company assignment lists company names as plain text, has no Priority, and the library needs no approval (11 Dec 2026)', () => {
  const admin = readFileSync(new URL('../src/StandardComputationAdmin.jsx', import.meta.url), 'utf8');
  assert.match(admin, /<td>\{assignedText\(item\.code\)\.join\(', '\)\}<\/td>/);
  assert.doesNotMatch(admin, /<th>Priority<\/th>|Priority for/);
  assert.match(admin, /\{FORMULA_APPROVAL_REQUIRED && <ApprovalQueue/);
  const approvals = readFileSync(new URL('../src/computationApprovals.js', import.meta.url), 'utf8');
  assert.match(approvals, /export const FORMULA_APPROVAL_REQUIRED = false;/);
});

test('Company Loan Step 3 has Remarks, recorded as the reason in the audit trail (11 Dec 2026)', () => {
  const src = readFileSync(new URL('../src/serviceModules.jsx', import.meta.url), 'utf8');
  const loans = src.slice(src.indexOf("  loans: {"), src.indexOf("  allowances: {"));
  assert.match(loans, /finalFields: \[[\s\S]*key: 'remarks', label: 'Remarks', type: 'textarea'/);
  assert.match(src, /reason: \['bonuses', 'earnings', 'deductions', 'loans'\]\.includes\(moduleKey\) \? String\(draft\.remarks/);
});

test('Loans: Date Granted beside Effectivity Date, then Start beside End Date; Paid once the balance is zero (14 Dec 2026)', () => {
  const src = readFileSync(new URL('../src/EmployeeMasterfile.jsx', import.meta.url), 'utf8');
  const loans = src.slice(src.indexOf("key: 'loans', title: 'Loans'"), src.indexOf("key: 'loans', title: 'Loans'") + 6000);
  assert.match(loans, /\['effectiveDate', 'Effectivity Date', 'date'\], \['dateGranted', 'Date Granted', 'date'\], \['startDate', 'Start', 'monthyear'\], \['endDate', 'End Date', 'date'\],/);
  assert.match(src, /loanStatus: totalLoan > 0 && balance <= 0 \? 'Paid'/);
  assert.match(src, /deductionStatus: total > 0 && balance <= 0 \? 'Paid'/);
});
