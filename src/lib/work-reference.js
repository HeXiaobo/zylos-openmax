const UUID_PATTERN = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const WORK_REFERENCE_RE = new RegExp(
  String.raw`(?<!\\)\[(#(?:\\[\\\[\]]|[^\\\[\]\r\n])+)\]\((kb:\/\/(${UUID_PATTERN}))\)|\[([^\]]+)\]\(((proj|issue):\/\/(${UUID_PATTERN}))\)|\b((proj|issue|kb):\/\/(${UUID_PATTERN}))(?![\w-])`,
  'g',
);
const WORK_REFERENCE_KINDS = { proj: 'project', issue: 'issue', kb: 'kb-page' };

export const MAX_WORK_REFERENCES = 10;

function escapeXmlAttribute(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function extractWorkReferences(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const references = [];
  const seen = new Set();
  WORK_REFERENCE_RE.lastIndex = 0;
  let match = WORK_REFERENCE_RE.exec(text);
  while (match) {
    const [ , kbLabel, kbURI, kbID, legacyLabel, legacyURI, legacyScheme, legacyID, bareURI, bareScheme, bareID] = match;
    const uri = kbURI || legacyURI || bareURI;
    const kind = WORK_REFERENCE_KINDS[kbURI ? 'kb' : legacyScheme || bareScheme];
    const id = kbID || legacyID || bareID;
    const label = kbLabel ? kbLabel.slice(1).replace(/\\([\\\[\]])/g, '$1') : legacyLabel?.replace(/^#/, '') || '';
    if (!seen.has(uri)) {
      seen.add(uri);
      references.push({
        kind,
        id,
        uri,
        label,
      });
      if (references.length === MAX_WORK_REFERENCES) break;
    }
    match = WORK_REFERENCE_RE.exec(text);
  }
  return references;
}

export function formatWorkReferenceContext(references) {
  if (!Array.isArray(references) || references.length === 0) return '';
  const items = references.slice(0, MAX_WORK_REFERENCES).map((reference) => {
    const tag = reference.kind === 'kb-page' ? 'kb-page' : reference.kind === 'project' ? 'project' : 'issue';
    const label = (reference.label || tag === 'kb-page')
      ? ` label="${escapeXmlAttribute(reference.label)}"`
      : '';
    return `  <${tag} id="${escapeXmlAttribute(reference.id)}" uri="${escapeXmlAttribute(reference.uri)}"${label} />`;
  });
  return [
    '<work-references>',
    'These are existing work objects referenced by the human. A reference establishes context only; it does not start work or grant access.',
    ...items,
    '</work-references>',
  ].join('\n');
}
