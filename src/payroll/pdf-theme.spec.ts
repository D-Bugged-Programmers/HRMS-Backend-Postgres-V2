import { APP_PRIMARY, APP_SOFT, lighten, resolvePdfTheme } from './pdf-theme';

describe('resolvePdfTheme', () => {
  it('uses the app teal when no colour was chosen', () => {
    expect(resolvePdfTheme([undefined, null], [null]).primary).toBe(
      APP_PRIMARY,
    );
    expect(resolvePdfTheme([]).soft).toBe(APP_SOFT);
  });

  it('treats the saved defaults (blue, old purple) as not chosen', () => {
    expect(resolvePdfTheme(['#0646b8', '#0646B8']).primary).toBe(APP_PRIMARY);
    expect(resolvePdfTheme(['#5546e0']).primary).toBe(APP_PRIMARY);
  });

  it('uses a colour the company chose, template before organization brand', () => {
    expect(resolvePdfTheme(['#007f73', '#aa0000']).primary).toBe('#007f73');
    expect(resolvePdfTheme(['#0646b8', '#aa0000']).primary).toBe('#aa0000');
  });

  it('ignores values that are not hex colours', () => {
    expect(resolvePdfTheme(['red', 'teal']).primary).toBe(APP_PRIMARY);
  });

  it('derives a light fill from a chosen colour', () => {
    expect(resolvePdfTheme(['#007f73']).soft).toBe(lighten('#007f73', 0.88));
    expect(lighten('#000000', 1)).toBe('#ffffff');
    expect(lighten('#336699', 0)).toBe('#336699');
  });
});
