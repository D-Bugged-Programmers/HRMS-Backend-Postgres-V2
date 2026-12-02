import { letterDocType } from './document-numbering';

describe('which number series a letter uses', () => {
  const numbering = { offerLetter: { format: 'OL-{00001}' }, warningLetter: { format: ' ' } };

  it('its own entry, including for a variant of the template', () => {
    expect(letterDocType(numbering, 'offerLetter')).toBe('offerLetter');
    expect(letterDocType(numbering, 'offerLetter#2')).toBe('offerLetter');
  });

  it('the shared series when it has no format of its own', () => {
    expect(letterDocType(numbering, 'appreciationLetter')).toBe('letter');
    expect(letterDocType(numbering, 'warningLetter')).toBe('letter');
    expect(letterDocType(null, 'offerLetter')).toBe('letter');
  });
});
