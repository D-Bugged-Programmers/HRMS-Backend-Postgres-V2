import { appPunchAllowed, resolveAttendanceMethod } from './attendance-method';

describe('resolveAttendanceMethod', () => {
  it("uses the employee's own setting over the company's", () => {
    expect(resolveAttendanceMethod('BIOMETRIC', { attendanceMethod: 'MOBILE' })).toBe('BIOMETRIC');
    expect(resolveAttendanceMethod('MOBILE', { attendanceMethod: 'BIOMETRIC' })).toBe('MOBILE');
    expect(resolveAttendanceMethod('BOTH', { attendanceMethod: 'BIOMETRIC' })).toBe('BOTH');
  });
  it('DEFAULT follows the company default', () => {
    expect(resolveAttendanceMethod('DEFAULT', { attendanceMethod: 'BIOMETRIC' })).toBe('BIOMETRIC');
    expect(resolveAttendanceMethod(undefined, { attendanceMethod: 'MOBILE' })).toBe('MOBILE');
  });
  it('a company that never set it keeps today\'s behaviour (either way)', () => {
    expect(resolveAttendanceMethod('DEFAULT', {})).toBe('BOTH');
    expect(resolveAttendanceMethod(null, null)).toBe('BOTH');
    expect(resolveAttendanceMethod(null, { attendanceMethod: 'NOPE' })).toBe('BOTH');
  });
  it('only a biometric-only person is kept out of the app punch', () => {
    expect(appPunchAllowed('BIOMETRIC')).toBe(false);
    expect(appPunchAllowed('MOBILE')).toBe(true);
    expect(appPunchAllowed('BOTH')).toBe(true);
  });
});
