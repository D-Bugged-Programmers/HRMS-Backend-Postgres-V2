import { toTsQuery, detectIntents, expandQuestion, periodLabel, suggestionsFor, searchPolicies, splitIntoSections, tokenize, describeHolidayDates, groupHolidays, stripTableHeaders, usefulPolicyHits } from './ask-hr-logic';

describe('ask-hr-logic', () => {
  it('drops filler words and trims plurals', () => {
    expect(tokenize('What is the notice periods?')).toEqual(['notice', 'period']);
  });

  it('detects the personal-data lookups', () => {
    expect(detectIntents('How many casual leaves are left?')).toContain('balance');
    expect(detectIntents('Is Diwali a holiday')).toContain('holiday');
    expect(detectIntents('show my offer letter')).toContain('letters');
    expect(detectIntents('who is on leave today')).toContain('onLeave');
    expect(detectIntents('what was my net pay last month')).toContain('payroll');
    expect(detectIntents('what is the dress code')).toEqual([]);
  });

  it('splits on numbered headings and finds the right section', () => {
    const text = '1. Notice Period\nEmployees must serve 60 days notice before leaving the company.\n2. Dress Code\nBusiness casual is expected Monday to Thursday.';
    expect(splitIntoSections(text)).toHaveLength(2);
    const hits = searchPolicies('what is the notice period', [{ id: 'p1', title: 'HR Policy', contentText: text }]);
    expect(hits[0].heading).toBe('1. Notice Period');
    expect(hits[0].snippet).toContain('60 days');
  });

  it('returns nothing when no policy mentions the words', () => {
    expect(searchPolicies('maternity benefits', [{ id: 'p1', title: 'HR', contentText: '1. Dress Code\nCasual.' }])).toEqual([]);
    expect(searchPolicies('anything', [{ id: 'p1', title: 'HR', contentText: null }])).toEqual([]);
  });

  it('labels a payslip month and offers only the examples that are switched on', () => {
    expect(periodLabel(10, 2026)).toBe('Oct 2026');
    expect(suggestionsFor({ leave: true, payroll: true, letters: true })).toContain('What is my salary?');
    const off = suggestionsFor({ leave: false, payroll: false, letters: false });
    expect(off).not.toContain('What is my salary?');
    expect(off).not.toContain('How many leaves do I have left?');
  });

  it('finds a policy by another wording of the same thing', () => {
    const wfh = [{ id: 'p', title: 'Policy', contentText: '4. Flexible Work\nStaff may work from home two days a week with manager approval.' }];
    expect(searchPolicies('what is the WFH policy', wfh)[0]?.snippet).toContain('work from home');
    const mat = [{ id: 'p', title: 'Policy', contentText: '7. Parental Leave\nParental leave of 26 weeks is given to new mothers.' }];
    expect(searchPolicies('maternity benefits', mat)[0]?.heading).toBe('7. Parental Leave');
    expect(searchPolicies('can I resign', [{ id: 'p', title: 'P', contentText: '2. Separation\nSubmit a resignation letter to HR.' }])).toHaveLength(1);
  });

  it('keeps unrelated words as their own ideas', () => {
    expect(expandQuestion('wfh on fridays')).toEqual([expect.arrayContaining(['work from home']), ['friday']]);
  });

  it('builds a word-index query from the question and its synonyms', () => {
    const q = toTsQuery('wfh policy') as string;
    expect(q).toContain('(wfh:*)');
    expect(q).toContain('(work:* & from:* & home:*)');
    expect(q).toContain('(policy:*)');
    expect(toTsQuery('a ?')).toBeNull();
  });
});


describe('holiday answers', () => {
  const fmt = (d: string) => `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`;
  it('one entry per holiday name; a date listed twice is one date; two different days keep both', () => {
    const g = groupHolidays([
      { name: 'Diwali', date: '2026-11-10' },
      { name: 'Diwali ', date: '2026-11-11' },
      { name: 'diwali', date: '2026-11-10' }, // the same day again (company-wide and for a department)
      { name: 'Christmas', date: '2026-12-25' },
    ]);
    expect(g).toEqual([
      { name: 'Diwali', date: '2026-11-10', dates: ['2026-11-10', '2026-11-11'] },
      { name: 'Christmas', date: '2026-12-25', dates: ['2026-12-25'] },
    ]);
  });
  it('describes one day, days in a row, and separate days, in DD-MM-YYYY', () => {
    expect(describeHolidayDates(['2026-11-10'], fmt)).toBe('10-11-2026');
    expect(describeHolidayDates(['2026-11-10', '2026-11-11'], fmt)).toBe('10-11-2026 to 11-11-2026, 2 days');
    expect(describeHolidayDates(['2026-12-30', '2026-12-31', '2027-01-01'], fmt)).toBe('30-12-2026 to 01-01-2027, 3 days');
    expect(describeHolidayDates(['2026-11-10', '2026-11-15'], fmt)).toBe('10-11-2026 and 15-11-2026');
    expect(describeHolidayDates([], fmt)).toBe('');
  });
});

describe('policy excerpts', () => {
  const hit = (snippet: string) => ({ policyId: 'p', title: 'Holiday List 2027', heading: '', snippet, score: 3 });
  it('removes a raw table header', () => {
    expect(stripTableHeaders('Holiday List 2027 Sr.No. Date Day Description 1 01-01-2027 Friday New Year')).toBe('1 01-01-2027 Friday New Year');
  });
  it('drops an excerpt that is only a header, keeps one that still mentions the question', () => {
    const only = hit('Holiday List 2027 Sr.No. Date Day Description');
    const real = hit('Holiday List 2027 Sr.No. Date Day Description 9 10-11-2027 Wednesday Diwali');
    expect(usefulPolicyHits('Is Diwali a holiday?', [only])).toEqual([]);
    const kept = usefulPolicyHits('Is Diwali a holiday?', [only, real]);
    expect(kept).toHaveLength(1);
    expect(kept[0].snippet).toBe('9 10-11-2027 Wednesday Diwali');
  });
  it('leaves an ordinary policy excerpt exactly as it was', () => {
    const p = hit('Employees must serve 60 days notice before leaving the company.');
    expect(usefulPolicyHits('what is the notice period', [p])).toEqual([p]);
  });
});
