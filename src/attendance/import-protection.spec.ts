import { AttendanceSource as Src, AttendanceStatus as St } from '@prisma/client';
import { importSkipReason, isHalfLeaveStamp } from './import-protection';

const day = (over: object = {}) => ({
  status: St.ABSENT,
  source: Src.SYSTEM,
  inTime: null,
  ...over,
});
const at = new Date('2026-10-05T04:00:00Z');

describe('importSkipReason', () => {
  it('leaves open a day nobody marked', () => {
    expect(importSkipReason(null, false)).toBeNull();
    for (const status of [St.ABSENT, St.WEEKLY_OFF, St.HOLIDAY]) {
      expect(importSkipReason(day({ status }), false)).toBeNull();
    }
    // An auto-written Absent has no punch behind it, whatever its source says.
    expect(importSkipReason(day({ source: Src.FACE_API }), false)).toBeNull();
    // Always present, and an earlier import.
    expect(importSkipReason(day({ status: St.PRESENT, inTime: at }), false)).toBeNull();
    expect(importSkipReason(day({ status: St.PRESENT, source: Src.EXCEL_IMPORT, inTime: at }), false)).toBeNull();
  });

  it('keeps regularizations; approved leave and punched days take the file', () => {
    expect(importSkipReason(day({ status: St.ON_LEAVE }), false)).toBe('On leave');
    expect(importSkipReason(day({ status: St.ON_LEAVE }), true)).toBeNull();
    expect(importSkipReason(day({ source: Src.REGULARIZED }), false)).toBe('Already regularized');
    expect(importSkipReason(day({ regularization: { status: 'pending' } }), false)).toBe('A regularization request is waiting');
    expect(importSkipReason(day({ regularization: { status: 'rejected' } }), false)).toBeNull();
    expect(importSkipReason(day({ status: St.PRESENT, source: Src.FACE_API, inTime: at }), false)).toBeNull();
  });

  it('a half day of leave is not skipped, even with a real punch under it', () => {
    const stamp = day({ status: St.HALF_DAY });
    expect(isHalfLeaveStamp(stamp)).toBe(true);
    expect(importSkipReason(stamp, true)).toBeNull();
    expect(importSkipReason({ ...stamp, inTime: at, leaveOverriddenSource: Src.FACE_API }, true)).toBeNull();
    // A short day that was worked is not a stamp.
    expect(isHalfLeaveStamp(day({ status: St.HALF_DAY, source: Src.FACE_API }))).toBe(false);
  });
});
