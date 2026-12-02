import {
  EMAIL_PREHEADERS,
  EMAIL_TEMPLATE_DEFAULTS,
} from './email-template-defaults';
import {
  EMAIL_SHELL_MARKER,
  button,
  deriveBrandPalette,
  finalizeEmailHtml,
  statusTone,
  wrapEmailShell,
} from './email-layout';
import { renderTemplate } from './render-template';

const branding = {
  companyName: "D'Rect HR",
  phone: '+91-9999999999',
  contactEmail: 'hr@example.com',
  logoImgTag: '',
};

// Every {{placeholder}} a default body/subject/preheader uses must be one of the variables
// its real call site supplies (see the audit in the redesign notes) — anything else would
// render as a literal "{{x}}" in a real email.
const COMMON = ['employeeName', 'companyName'];
const SUPPLIED: Record<string, string[]> = {
  BIRTHDAY: [
    'companyPhone',
    'companyWebsite',
    'companyEmail',
    'companyAddress',
    'companyLogo',
  ],
  NEW_JOINER_ANNOUNCEMENT: [
    'designation',
    'departmentLine',
    'intro',
    'companyPhone',
    'companyWebsite',
    'companyEmail',
    'companyAddress',
    'companyLogo',
  ],
  WORK_ANNIVERSARY: [
    'years',
    'companyPhone',
    'companyWebsite',
    'companyEmail',
    'companyAddress',
    'companyLogo',
  ],
  ABSENT_MARKED: ['date'],
  WFH_DECISION: ['decision', 'date', 'comments'],
  REGULARIZATION_DECISION: ['decision', 'date', 'comments'],
  LEAVE_DECISION: ['decision', 'startDate', 'endDate', 'comments'],
  COMP_OFF_DECISION: ['decision', 'earnedForDate'],
  OVERTIME_STATUS: ['hours', 'date', 'status'],
  LEAVE_ENCASHMENT_STATUS: ['days', 'amount', 'status'],
  LOAN_SANCTIONED: ['loanType', 'principal', 'emiAmount', 'tenureMonths'],
  LOAN_STATUS_UPDATE: ['loanType', 'status', 'reason', 'outstandingBalance'],
  REIMBURSEMENT_STATUS: ['amount', 'category', 'status', 'comments'],
  PAYSLIP_ISSUED: ['month', 'year', 'netPay'],
  TAX_DECLARATION_VERIFIED: ['taxYearLabel', 'financialYear'],
  PERFORMANCE_RATING_PUBLISHED: ['financialYear', 'rating'],
  OFFBOARDING_INITIATED: ['lastWorkingDay'],
  SETTLEMENT_PROCESSED: ['netSettlementAmount', 'netSettlementAmountInWords'],
  DOCUMENT_STATUS: ['fileName', 'status', 'reason'],
  WELCOME_EMAIL: ['employeeId', 'email', 'setPasswordUrl', 'loginUrl'],
  LOGIN_CREDENTIALS_RESENT: [
    'employeeId',
    'email',
    'setPasswordUrl',
    'loginUrl',
  ],
  FOUNDER_ACCOUNT_WELCOME: ['loginUrl'],
  PASSWORD_RESET: ['resetUrl'],
  ACCOUNT_ACTIVATED: ['email'],
  SETUP_COMPLETE: ['loginUrl'],
  LETTER_SENT: ['letterName'],
  PASSWORD_CHANGED: ['changedAt'],
  ROLE_CHANGED: ['previousRole', 'newRole'],
  SALARY_REVISED: ['effectiveFrom'],
  EXIT_COMPLETED: ['lastWorkingDay'],
  EXIT_DOCUMENTS_PACK: ['lastWorkingDay', 'payslipCount'],
  APPROVALS_DIGEST: [
    'totalPending',
    'leaveCount',
    'regularizationCount',
    'wfhCount',
    'compOffCount',
    'overtimeCount',
    'encashmentCount',
    'reimbursementCount',
    'loanCount',
    'reviewUrl',
  ],
  PROBATION_ENDING: [
    'subjectName',
    'daysLeft',
    'probationEndDate',
    'reviewUrl',
  ],
  PAYROLL_CUTOFF_REMINDER: [
    'payrollMonth',
    'processingDate',
    'daysLeft',
    'totalPending',
    'leaveCount',
    'regularizationCount',
    'wfhCount',
    'overtimeCount',
    'loanCount',
    'reviewUrl',
  ],
  STATUTORY_DUE_REMINDER: [
    'dueLabel',
    'dueDate',
    'duePeriod',
    'daysLeft',
    'reviewUrl',
  ],
  MISSED_PUNCH_OUT: ['date', 'inTime', 'reviewUrl'],
  APPROVAL_ESCALATION: [
    'totalPending',
    'thresholdDays',
    'oldestSummary',
    'requestList',
    'reviewUrl',
  ],
  LEAVE_EXPIRY_REMINDER: ['leaveSummary', 'daysLeft', 'reviewUrl'],
  MISSING_DOCUMENTS_REMINDER: ['missingCount', 'missingDocuments', 'reviewUrl'],
  MISSING_DOCUMENTS_SUMMARY: ['employeeCount', 'reviewUrl'],
  HOLIDAY_CALENDAR_REMINDER: ['nextYear', 'holidayCount', 'reviewUrl'],
  TAX_DECLARATION_REMINDER: ['taxYearLabel', 'financialYear', 'deadline', 'reviewUrl'],
  EXIT_HANDOVER_REMINDER: ['lastWorkingDay', 'when', 'tasks', 'reviewUrl'],
  EXIT_CLEARANCE_REMINDER: [
    'subjectName',
    'lastWorkingDay',
    'when',
    'openItems',
    'reviewUrl',
  ],
  PROBATION_DECISION: ['outcome', 'dateLabel', 'decisionDate', 'note'],
  RESIGNATION_DECISION: ['decision', 'detail', 'lastWorkingDay', 'note'],
  ASSET_ALLOCATED: ['assetName', 'assetType', 'assetTag', 'allocatedDate'],
  ASSET_RETURN_REMINDER: ['assetList', 'assetCount', 'lastWorkingDay'],
  LOAN_EMI_DUE: ['loanType', 'month', 'emiAmount', 'outstanding'],
  LOAN_CLOSED: ['loanType', 'amount', 'closedOn'],
  FORM16_AVAILABLE: ['taxYearLabel', 'financialYear', 'formName', 'downloadUrl'],
  ONBOARDING_REMINDER: ['pendingItems', 'profileUrl'],
  RESIGNATION_SUBMITTED: ['subjectName', 'requestedLwd', 'reason', 'reviewUrl'],
  RESIGNATION_PENDING_REMINDER: ['subjectName', 'requestedLwd', 'daysWaiting', 'reviewUrl'],
};

describe('email layout', () => {
  it('only references variables its call site supplies (subject, body, preheader)', () => {
    for (const t of EMAIL_TEMPLATE_DEFAULTS) {
      const allowed = new Set([...COMMON, ...(SUPPLIED[t.occasionKey] ?? [])]);
      const text = `${t.subject} ${t.bodyHtml} ${EMAIL_PREHEADERS[t.occasionKey] ?? ''}`;
      const used = [...text.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map(
        (m) => m[1],
      );
      const unknown = used.filter((v) => !allowed.has(v));
      expect({ key: t.occasionKey, unknown }).toEqual({
        key: t.occasionKey,
        unknown: [],
      });
    }
  });

  it('every default has a preheader and renders to clean, script-free, wrapped HTML', () => {
    for (const t of EMAIL_TEMPLATE_DEFAULTS) {
      expect(EMAIL_PREHEADERS[t.occasionKey]).toBeTruthy();
      const vars: Record<string, string> = {};
      for (const k of [...COMMON, ...(SUPPLIED[t.occasionKey] ?? [])])
        vars[k] = `v_${k}`;
      const html = wrapEmailShell(
        finalizeEmailHtml(renderTemplate(t.bodyHtml, vars)),
        {
          preheader: renderTemplate(EMAIL_PREHEADERS[t.occasionKey], vars),
          branding,
        },
      );
      expect(html.startsWith(EMAIL_SHELL_MARKER)).toBe(true);
      expect(html).not.toMatch(/\{\{|<script|data-opt|data-status/);
      expect(html).toContain("D'Rect HR");
    }
  });

  it('is idempotent and hides optional blocks that render empty', () => {
    const once = wrapEmailShell('<p>x</p>', { branding });
    expect(wrapEmailShell(once, { branding })).toBe(once);
    const leave = EMAIL_TEMPLATE_DEFAULTS.find(
      (t) => t.occasionKey === 'LEAVE_DECISION',
    )!;
    const base = {
      employeeName: 'A',
      decision: 'APPROVED',
      startDate: 's',
      endDate: 'e',
    };
    const withoutComment = finalizeEmailHtml(
      renderTemplate(leave.bodyHtml, { ...base, comments: '' }),
    );
    const withComment = finalizeEmailHtml(
      renderTemplate(leave.bodyHtml, { ...base, comments: 'Enjoy' }),
    );
    expect(withoutComment).not.toContain('>Comments<');
    expect(withComment).toContain('>Comments<');
    expect(withComment).toContain('Enjoy');
  });

  it('maps status words to the frontend badge tones', () => {
    expect(statusTone('APPROVED')).toBe('success');
    expect(statusTone('REJECTED')).toBe('error');
    expect(statusTone('PENDING')).toBe('warning');
    expect(statusTone('CANCELLED')).toBe('neutral');
  });
});

describe('brand colour', () => {
  const wrap = (primaryColor?: string | null) =>
    wrapEmailShell(button('https://x.test', 'Go'), {
      branding: { ...branding, primaryColor },
    });

  it('default colour, missing and invalid values give identical output', () => {
    const base = wrap('#007f73');
    expect(wrap(undefined)).toBe(base);
    expect(wrap(null)).toBe(base);
    expect(wrap('red')).toBe(base);
    expect(wrap('#abc')).toBe(base);
    expect(wrap('#007f73')).toBe(base);
  });

  it('the old indigo default (a company that never picked a colour) follows the new default', () => {
    expect(wrap('#5546e0')).toBe(wrap('#007f73'));
    expect(wrap('#5546E0')).toBe(wrap('#007f73'));
    expect(wrap('#5546e0')).not.toContain('#5546e0');
  });

  it('the previous blue default follows the new teal default, in both the colour and stored templates', () => {
    expect(wrap('#0646b8')).toBe(wrap('#007f73'));
    expect(wrap('#0646B8')).toBe(wrap('#007f73'));
    expect(wrap('#0646b8')).not.toContain('#0646b8');
    const saved = '<a href="x" style="color:#0646b8;">Log in</a>';
    expect(wrapEmailShell(saved, { branding: { ...branding, primaryColor: undefined } })).toContain('color:#007f73');
    expect(wrapEmailShell(saved, { branding: { ...branding, primaryColor: '#0f766e' } })).toContain('color:#0f766e');
  });

  it('a template saved before the change (old indigo literals) is shown in the default teal, or in the company colour', () => {
    const saved = '<a href="x" style="color:#5546e0;">Log in</a>';
    expect(wrapEmailShell(saved, { branding: { ...branding, primaryColor: undefined } })).toContain('color:#007f73');
    expect(wrapEmailShell(saved, { branding: { ...branding, primaryColor: '#0f766e' } })).toContain('color:#0f766e');
  });

  it('rejects malicious strings', () => {
    const evil = '#fff;}</style><script>';
    expect(deriveBrandPalette(evil).primary).toBe('#007f73');
    const html = wrap(evil);
    expect(html).not.toContain('<script>');
    expect(html).toBe(wrap('#007f73'));
  });

  it('applies a custom colour to header tile, button and links', () => {
    const html = wrap('#0f766e');
    expect(html).toContain('background:#0f766e');
    expect(html).toContain('a{color:#0f766e;}');
    expect(html).not.toContain('#5546e0');
  });

  it('derives soft (lighter) and deep (darker) shades', () => {
    const p = deriveBrandPalette('#0f766e');
    expect(p.primarySoft).toBe('#ecf4f3');
    expect(p.primaryDeep).toBe('#0b534d');
  });

  it('picks button text colour by luminance', () => {
    expect(deriveBrandPalette('#0f766e').onPrimary).toBe('#ffffff');
    expect(deriveBrandPalette('#ffe066').onPrimary).toBe('#14161d');
    expect(wrap('#ffe066')).toContain('color:#14161d;text-decoration:none');
    expect(wrap('#0f766e')).toContain('color:#ffffff;text-decoration:none');
  });
});
