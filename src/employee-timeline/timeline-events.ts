import { TimelineCategory } from '@prisma/client';

// Canonical Employee Timeline event registry — ported verbatim from the
// original release's utils/timeline.js EVENT_META. Every service that changes
// something worth showing on the 360° Employee Timeline calls
// EmployeeTimelineService.logEvent() with an eventKey from here, right
// next to the existing AuditLogService.log() call for that same action —
// same code path, same data, so Timeline and Audit Log can never drift
// apart.

export interface TimelineEventMeta {
  category: TimelineCategory;
  title: string;
}

export const EVENT_META: Record<string, TimelineEventMeta> = {
  // Recruitment
  EMPLOYEE_RECORD_CREATED: {
    category: 'RECRUITMENT',
    title: 'Employee Record Created',
  },
  OFFER_LETTER_GENERATED: {
    category: 'RECRUITMENT',
    title: 'Offer Letter Generated',
  },
  OFFER_ACCEPTED: { category: 'RECRUITMENT', title: 'Offer Accepted' },
  JOINING_CONFIRMED: { category: 'RECRUITMENT', title: 'Joining Confirmed' },
  // Employment
  JOINED_COMPANY: { category: 'EMPLOYMENT', title: 'Joined Company' },
  ONBOARDING_STARTED: { category: 'EMPLOYMENT', title: 'Onboarding Started' },
  DOCUMENTS_SUBMITTED: { category: 'EMPLOYMENT', title: 'Documents Submitted' },
  DOCUMENTS_VERIFIED: { category: 'EMPLOYMENT', title: 'Documents Verified' },
  PROBATION_STARTED: { category: 'EMPLOYMENT', title: 'Probation Started' },
  PROBATION_EXTENDED: { category: 'EMPLOYMENT', title: 'Probation Extended' },
  EMPLOYMENT_CONFIRMED: {
    category: 'EMPLOYMENT',
    title: 'Employment Confirmed',
  },
  EMPLOYMENT_ON_HOLD: { category: 'EMPLOYMENT', title: 'Employment On Hold' },
  EMPLOYEE_UPDATED: {
    category: 'EMPLOYMENT',
    title: 'Employee Record Updated',
  },
  ASSET_ALLOCATED: { category: 'EMPLOYMENT', title: 'Asset Allocated' },
  ASSET_RETURNED: { category: 'EMPLOYMENT', title: 'Asset Returned' },
  LETTER_EMAILED: { category: 'EMPLOYMENT', title: 'Letter Emailed' },
  // A per-person setting HR switches, not something that happened to their attendance or leave.
  FIELD_TRACKING_ENABLED: {
    category: 'EMPLOYMENT',
    title: 'Live Tracking Turned On',
  },
  FIELD_TRACKING_DISABLED: {
    category: 'EMPLOYMENT',
    title: 'Live Tracking Turned Off',
  },
  ASSET_STATUS_CHANGED: {
    category: 'EMPLOYMENT',
    title: 'Asset Status Changed',
  },
  ASSET_REMOVED: { category: 'EMPLOYMENT', title: 'Asset Removed' },
  // Organization
  DEPARTMENT_CHANGED: { category: 'ORGANIZATION', title: 'Department Changed' },
  DESIGNATION_CHANGED: {
    category: 'ORGANIZATION',
    title: 'Designation Changed',
  },
  ROLE_CHANGED: { category: 'ORGANIZATION', title: 'Role Changed' },
  REPORTING_MANAGER_CHANGED: {
    category: 'ORGANIZATION',
    title: 'Reporting Manager Changed',
  },
  WORK_LOCATION_CHANGED: {
    category: 'ORGANIZATION',
    title: 'Work Location Changed',
  },
  BRANCH_CHANGED: { category: 'ORGANIZATION', title: 'Branch Changed' },
  COST_CENTER_CHANGED: {
    category: 'ORGANIZATION',
    title: 'Cost Center Changed',
  },
  // Payroll
  SALARY_STRUCTURE_ASSIGNED: {
    category: 'PAYROLL',
    title: 'Salary Structure Assigned',
  },
  SALARY_REVISION: { category: 'PAYROLL', title: 'Salary Revision' },
  PAYROLL_TEMPLATE_CHANGED: {
    category: 'PAYROLL',
    title: 'Payroll Template Changed',
  },
  BANK_DETAILS_UPDATED: { category: 'PAYROLL', title: 'Bank Details Updated' },
  TAX_REGIME_CHANGED: { category: 'PAYROLL', title: 'Tax Regime Changed' },
  PAYROLL_PROCESSED: { category: 'PAYROLL', title: 'Payroll Processed' },
  LOAN_REQUESTED: { category: 'PAYROLL', title: 'Loan Requested' },
  LOAN_APPROVED: { category: 'PAYROLL', title: 'Loan Approved' },
  LOAN_REJECTED: { category: 'PAYROLL', title: 'Loan Rejected' },
  LOAN_ISSUED: { category: 'PAYROLL', title: 'Loan Issued' },
  LOAN_REPAYMENT_RECORDED: {
    category: 'PAYROLL',
    title: 'Loan Repayment Recorded',
  },
  REIMBURSEMENT_SUBMITTED: {
    category: 'PAYROLL',
    title: 'Reimbursement Submitted',
  },
  REIMBURSEMENT_REVIEWED: {
    category: 'PAYROLL',
    title: 'Reimbursement Reviewed',
  },
  // Attendance & Leave
  ATTENDANCE_REGULARIZED: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Attendance Regularized',
  },
  LEAVE_APPROVED: { category: 'ATTENDANCE_LEAVE', title: 'Leave Approved' },
  LEAVE_REJECTED: { category: 'ATTENDANCE_LEAVE', title: 'Leave Rejected' },
  LEAVE_CANCELLED: { category: 'ATTENDANCE_LEAVE', title: 'Leave Cancelled' },
  COMP_OFF_REQUESTED: { category: 'ATTENDANCE_LEAVE', title: 'Comp-Off Requested' },
  COMP_OFF_GRANTED: { category: 'ATTENDANCE_LEAVE', title: 'Comp-Off Granted' },
  COMP_OFF_REJECTED: { category: 'ATTENDANCE_LEAVE', title: 'Comp-Off Rejected' },
  WFH_REQUESTED: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Work From Home Requested',
  },
  WFH_APPROVED: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Work From Home Approved',
  },
  WFH_REJECTED: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Work From Home Rejected',
  },
  WFH_EXPIRED: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Work From Home Request Expired',
  },
  WFH_ESCALATED: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Work From Home Request Escalated',
  },
  WFH_WITHDRAWN: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Work From Home Withdrawn',
  },
  LEAVE_ENCASHMENT_REQUESTED: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Leave Encashment Requested',
  },
  LEAVE_ENCASHMENT_REVIEWED: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Leave Encashment Reviewed',
  },
  OVERTIME_LOGGED: { category: 'ATTENDANCE_LEAVE', title: 'Overtime Logged' },
  OVERTIME_REVIEWED: {
    category: 'ATTENDANCE_LEAVE',
    title: 'Overtime Reviewed',
  },
  // Performance
  PERFORMANCE_REVIEW: { category: 'PERFORMANCE', title: 'Performance Review' },
  PROMOTION: { category: 'PERFORMANCE', title: 'Promotion' },
  DEMOTION: { category: 'PERFORMANCE', title: 'Demotion' },
  AWARD: { category: 'PERFORMANCE', title: 'Award' },
  WARNING_LETTER: { category: 'PERFORMANCE', title: 'Warning Letter' },
  APPRECIATION: { category: 'PERFORMANCE', title: 'Appreciation' },
  // Compliance
  POLICY_ACKNOWLEDGED: {
    category: 'COMPLIANCE',
    title: 'Policy Document Acknowledged',
  },
  KYC_UPDATED: { category: 'COMPLIANCE', title: 'KYC Updated' },
  PF_UPDATED: { category: 'COMPLIANCE', title: 'PF Updated' },
  ESI_UPDATED: { category: 'COMPLIANCE', title: 'ESI Updated' },
  UAN_UPDATED: { category: 'COMPLIANCE', title: 'UAN Updated' },
  PAN_UPDATED: { category: 'COMPLIANCE', title: 'PAN Updated' },
  AADHAAR_UPDATED: { category: 'COMPLIANCE', title: 'Aadhaar Updated' },
  TAX_DECLARATION_UPDATED: {
    category: 'COMPLIANCE',
    title: 'Tax Declaration Updated',
  },
  // Exit
  RESIGNATION_SUBMITTED: { category: 'EXIT', title: 'Resignation Submitted' },
  RESIGNATION_APPROVED: { category: 'EXIT', title: 'Resignation Approved' },
  RESIGNATION_REJECTED: { category: 'EXIT', title: 'Resignation Rejected' },
  RESIGNATION_WITHDRAWN: { category: 'EXIT', title: 'Resignation Withdrawn' },
  RESIGNATION_WITHDRAWAL_REQUESTED: {
    category: 'EXIT',
    title: 'Resignation Withdrawal Requested',
  },
  RESIGNATION_WITHDRAWAL_APPROVED: {
    category: 'EXIT',
    title: 'Resignation Withdrawal Approved',
  },
  RESIGNATION_WITHDRAWAL_DECLINED: {
    category: 'EXIT',
    title: 'Resignation Withdrawal Declined',
  },
  NOTICE_PERIOD_STARTED: { category: 'EXIT', title: 'Notice Period Started' },
  NOTICE_PERIOD_EXTENDED: { category: 'EXIT', title: 'Notice Period Extended' },
  EXIT_INTERVIEW_COMPLETED: {
    category: 'EXIT',
    title: 'Exit Interview Completed',
  },
  FNF_INITIATED: {
    category: 'EXIT',
    title: 'Full & Final Settlement Initiated',
  },
  FNF_COMPLETED: {
    category: 'EXIT',
    title: 'Full & Final Settlement Completed',
  },
  RELIEVED: { category: 'EXIT', title: 'Relieved' },
  TERMINATED: { category: 'EXIT', title: 'Terminated' },
  ABSCONDED: { category: 'EXIT', title: 'Absconded' },
  // A direct manual deactivation (PATCH .../deactivate, or isActive:false
  // via the generic PATCH /employees/:id) — distinct from RELIEVED, which
  // is what offboarding's complete() logs for its own deactivation path.
  EMPLOYEE_DEACTIVATED: { category: 'EXIT', title: 'Employee Deactivated' },
  EMPLOYEE_REACTIVATED: {
    category: 'EMPLOYMENT',
    title: 'Employee Reactivated',
  },
};

export const TIMELINE_CATEGORIES: { value: TimelineCategory; label: string }[] =
  [
    { value: 'RECRUITMENT', label: 'Recruitment' },
    { value: 'EMPLOYMENT', label: 'Employment' },
    { value: 'ORGANIZATION', label: 'Organization' },
    { value: 'PAYROLL', label: 'Payroll' },
    { value: 'ATTENDANCE_LEAVE', label: 'Attendance & Leave' },
    { value: 'PERFORMANCE', label: 'Performance' },
    { value: 'COMPLIANCE', label: 'Compliance' },
    { value: 'EXIT', label: 'Exit' },
  ];
