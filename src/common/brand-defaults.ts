// Purpose: the one place that says what the platform's default brand colour is (teal green).
// Used by: email layout/palette, payslip PDF fallback, payroll-template defaults, email-template defaults.
// To change the default later: change DEFAULT_BRAND_PRIMARY (+ soft/deep), and add a migration that sets the column defaults
// in prisma/schema.prisma (Organization.primaryColor, PayrollTemplate.primaryColor) and moves rows still on the previous default.
// A company can always pick its own colour in Branding; this is only what applies when it has not.

export const DEFAULT_BRAND_PRIMARY = '#007f73';
export const DEFAULT_BRAND_SOFT = '#ebfffd';
export const DEFAULT_BRAND_DEEP = '#094943';

// Earlier defaults. A company still holding one of these never picked its own colour, so it follows the current default.
export const LEGACY_BRAND_INDIGO = { primary: '#5546e0', soft: '#eef1ff', deep: '#392e9c' } as const;
export const LEGACY_BRAND_BLUE = { primary: '#0646b8', soft: '#ebf2ff', deep: '#0e2754' } as const;
