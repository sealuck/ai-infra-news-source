import assert from 'node:assert/strict';
import type { Collection } from '../app/publication.js';
import { fetchPaper, plainText, readHtml, webEvidence } from './arxiv.js';

export interface ProfileConfig {
  targetId: string;
  name: string;
  organizationId: string;
  organization: string;
  home: string;
  organizationUrl: string;
  representativeWorks: { arxivId: string; role: string; roleUrl?: string }[];
}
export interface VerifiedAuthor {
  targetId: string;
  name: string;
  organizationId: string;
  organization: string;
  identityEvidence: string[];
  works: { title: string; role: string; evidence: string[] }[];
}
function passage(text: string, find: string) {
  const index = text.toLowerCase().indexOf(find.toLowerCase());
  return index < 0 ? null : text.slice(Math.max(0, index - 80), index + find.length + 130);
}

export async function verifyAuthor(profile: ProfileConfig) {
  const records: Collection['records'] = [];
  const coverage: Collection['coverage'] = [];
  let author: VerifiedAuthor | null = null;
  try {
    const [home, institution] = await Promise.all([readHtml(profile.home), readHtml(profile.organizationUrl)]);
    const profileText = plainText(home);
    const institutionText = plainText(institution);
    const homeName = passage(profileText, profile.name);
    const homeOrganization = passage(profileText, profile.organization);
    const institutionName = passage(institutionText, profile.name);
    assert(homeName && homeOrganization && institutionName, 'Personal and institutional sources do not jointly identify the affiliation');
    const aliases = ['profile:' + profile.targetId, 'organization:' + profile.targetId];
    author = { targetId: profile.targetId, name: profile.name, organizationId: profile.organizationId,
      organization: profile.organization, identityEvidence: aliases, works: [] };
    records.push({ alias: aliases[0], record: webEvidence('author-profile', profile.home, profile.targetId,
      { name: profile.name, organization: profile.organization, excerpts: [homeName, homeOrganization] }) });
    records.push({ alias: aliases[1], record: webEvidence('institution-profile', profile.organizationUrl, profile.targetId,
      { name: profile.name, organization: profile.organization, excerpt: institutionName }) });
  } catch (error) {
    coverage.push({ source: 'author-profile', scope: profile.targetId, status: 'failed', cursor: null, error: String(error) });
    return { records, coverage, author };
  }

  for (const work of profile.representativeWorks) {
    try {
      const paper = await fetchPaper(work.arxivId);
      assert(paper.payload.authors.includes(profile.name), 'Representative work does not list the matched author');
      const alias = 'work:' + paper.externalId + paper.revisionKey;
      records.push({ alias, record: paper });
      const evidence = [alias];
      let role = '作者';
      if (work.role === '共同一作' && work.roleUrl && paper.payload.authors.slice(0, 2).includes(profile.name)) {
        const roleHtml = await readHtml(work.roleUrl);
        const authorHeader = plainText(roleHtml.split(/class=["']ltx_abstract["']/i)[0]);
        const excerpt = passage(authorHeader, 'equal contribution');
        if (excerpt && passage(authorHeader, profile.name)) {
          const roleAlias = 'role:' + paper.externalId;
          records.push({ alias: roleAlias, record: webEvidence('paper-author-role', work.roleUrl, paper.externalId,
            { name: profile.name, role: work.role, excerpt }) });
          evidence.push(roleAlias);
          role = work.role;
        }
      }
      author.works.push({ title: paper.payload.title, role, evidence });
    } catch (error) {
      coverage.push({ source: 'representative-work', scope: work.arxivId, status: 'partial', cursor: null, error: String(error) });
    }
  }
  return { records, coverage, author };
}
