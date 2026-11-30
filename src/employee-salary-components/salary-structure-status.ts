// Purpose: whether a person's salary structure is really configured - the one answer the Salary Details screen and the salary
//   annexure (structure PDF) both go by.
// Important: only lines HR saved count as configuration. The defaults filled in for display (synthesizeMissingRows, e.g. HRA by
//   city) are not: on their own they made an untouched employee look set up, at zero. A saved zero is a real value; what makes a
//   structure unusable is having nothing saved, a percentage line whose base is not in it, or no amount anywhere.
import { breakdownStructure, type SummarizableRow } from './salary-structure-math';

export type SalaryStructureStatus = 'NOT_SET_UP' | 'INCOMPLETE' | 'READY';

export interface StructureAssessment {
  status: SalaryStructureStatus;
  // Why an INCOMPLETE structure is incomplete, in words for a person.
  issues: string[];
  // Percentage lines whose base is not part of the structure: there is nothing to work them out from, so they are not shown.
  excludedComponentCodes: string[];
}

const isEarning = (r: SummarizableRow) =>
  (r.componentRef?.type || 'EARNING') === 'EARNING' && !r.componentRef?.isEmployerContribution && r.isEnabled !== false;

// saved: the lines in force on the date. defaults: the lines filled in for components with nothing saved.
export function assessStructure(
  saved: SummarizableRow[],
  defaults: SummarizableRow[],
  nameByCode: Record<string, string> = {},
): StructureAssessment {
  if (saved.length === 0) return { status: 'NOT_SET_UP', issues: [], excludedComponentCodes: [] };

  const nameOf = (code: string) => nameByCode[code] || code;
  const candidates = [...saved, ...defaults].filter(isEarning);
  // The lines that can be worked out: every non-percentage line, then each percentage line whose base already can.
  const usable = new Set(candidates.filter((r) => r.valueType !== 'PERCENTAGE').map((r) => r.componentCode));
  for (let grew = true; grew; ) {
    grew = false;
    for (const r of candidates) {
      if (!usable.has(r.componentCode) && r.percentageOf && usable.has(r.percentageOf)) {
        usable.add(r.componentCode);
        grew = true;
      }
    }
  }
  const excluded = candidates.filter((r) => !usable.has(r.componentCode));
  const issues = excluded
    // A default is not something HR set up, and 0% of anything is nothing: neither makes the structure incomplete.
    .filter((r) => saved.includes(r) && Number(r.percentageValue ?? 0) > 0)
    .map((r) => {
      const line = r.componentRef?.name || nameOf(r.componentCode);
      return r.percentageOf
        ? `${line} is a percentage of ${nameOf(r.percentageOf)}, which is not part of this salary structure.`
        : `${line} is a percentage, but what it is a percentage of is not set.`;
    });
  const excludedComponentCodes = excluded.map((r) => r.componentCode);

  const total = breakdownStructure(
    [...saved, ...defaults].filter((r) => !excludedComponentCodes.includes(r.componentCode)),
    nameByCode,
  ).annualCTC;
  if (issues.length === 0 && total <= 0) issues.push('No salary amount has been entered.');

  return { status: issues.length ? 'INCOMPLETE' : 'READY', issues, excludedComponentCodes };
}
