// Purpose: what the weekly onboarding reminder tells one new joiner is still to do.
// Important: documents are named only when HR has marked them mandatory and this person has no upload of them that is not
// rejected - the same rule as profile completion (areMandatoryDocumentsUploaded) and the missing-documents reminder.
export function onboardingPending(
  mandatory: string[],
  documents: { docType: string; status: string }[],
  profileCompleted: boolean,
): { pendingItems: string; message: string } | null {
  const has = (name: string) => documents.some((d) => d.docType === name && d.status !== 'REJECTED');
  const owed = mandatory.filter((name) => !has(name));
  const rejected = owed.filter((name) => documents.some((d) => d.docType === name));
  const missing = owed.filter((name) => !rejected.includes(name));
  const steps = [
    // The stored flag also covers documents, so with documents owed it says nothing about the details by itself.
    ...(profileCompleted ? [] : ['complete your profile details']),
    ...(missing.length ? [`upload these required documents: ${missing.join(', ')}`] : []),
    ...(rejected.length ? [`upload these rejected documents again: ${rejected.join(', ')}`] : []),
  ];
  if (steps.length === 0) return null;
  const text = steps.join('; ');
  const pendingItems = text.charAt(0).toUpperCase() + text.slice(1);
  return { pendingItems, message: `Your onboarding is not finished yet. ${pendingItems}.` };
}
