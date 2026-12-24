import { isAuthorNote, openAlexBylineName } from '../collectors/paper-author-sources.js';
import type { paperCareer } from '../collectors/paper-career.js';
import type { PaperByline } from './paper-reading.js';

type Career = Awaited<ReturnType<typeof paperCareer>>;
const key = (text: string) => text.normalize('NFKC').replace(/\s+/g,' ').trim().toLowerCase();
const department = /^(?:college|school|department|faculty|dept\.?|division) (?:of |for )/i;
const notInstitution = /^(?:orcid\b|0{3,4}-\d{4}|[*†‡\d., -]+$)|@|https?:\/\//i;

// Collapse a department into its university only if that exact university
// is also separately printed. Keep named labs/centres and company teams.
export function compactInstitutions(values: string[]) {
  const cells = values.map(s=>s.replace(/\s+/g,' ').trim()).filter(s=>s && !isAuthorNote(s) && !notInstitution.test(s));
  const names = new Set(cells.map(key));
  const output = new Map<string,string>();
  for (const cell of cells) {
    if (output.has(key(cell))) continue;
    const parts = cell.split(/,\s*/);
    const parent = parts.findIndex((_,i)=>i>0 && names.has(key(parts.slice(i).join(', ')))
      && /\b(?:university|institute|college|universit[äé]t?)\b/i.test(parts[i]));
    if (parent>0) {
      const unit=parts.slice(0,parent).filter(p=>!department.test(p)).join(', ');
      if (unit) output.set(key(unit),unit);
    } else output.set(key(cell),cell);
  }
  return [...output.values()];
}

const localNames: Record<string,string> = {
  'Hunan University': '湖南大学', 'National University of Defense Technology': '国防科技大学',
  'National Supercomputing Center in Changsha': '国家超级计算长沙中心',
  'University of Michigan, Ann Arbor': '密歇根大学安娜堡分校',
  'University of California, Berkeley': '加州大学伯克利分校',
  'Peking University': '北京大学', 'Tongji University': '同济大学', 'Xiamen University': '厦门大学',
  'The Hong Kong University of Science and Technology': '香港科技大学',
  'University of Toronto': '多伦多大学', 'ETH Zurich': '苏黎世联邦理工学院',
  'Northwestern Polytechnical University': '西北工业大学', 'Shanghai University of Finance and Economics': '上海财经大学',
  'HKUST': '香港科技大学', 'Korea University': '高丽大学',
};
function display(s: string) {
  const short=s.replace(/(?:, Michigan)?, (?:USA|China|Canada|Switzerland)$/,'');
  const name = localNames[short] ?? short;
  return /^\p{Script=Latin}/u.test(name) ? ' '+name : name;
}

// The model never assigns roles. Use ordered names for first authorship and
// require an exact signed association for an individual's employer.
export function paperProfile(authors: string[], signed?: PaperByline, career?: Career, firstDate?: string) {
  const affiliations = compactInstitutions(signed?.affiliations ?? []);
  const first = authors[0];
  const owner = (name: string) => signed?.byline.filter(p=>openAlexBylineName(p.name)===openAlexBylineName(name)) ?? [];
  const mapped = authors.map(author=>owner(author));
  const common = affiliations.length===1 && mapped.length && mapped.every(rows=>rows.length===1 &&
    rows[0].affiliations.some(org=>key(org)===key(affiliations[0])));
  const bio = [first ? '第一作者为 ' + first + '。' : '作者署名待核实。'];
  if (!affiliations.length) bio.push('署名机构待核实。');
  else if (common) bio[0] = authors.length===1 ? first + ' 署名' + display(affiliations[0]) + '。'
    : '论文作者均署名' + display(affiliations[0]) + '，第一作者为 ' + first + '。';
  else {
    const lead = mapped[0]?.length===1 && mapped[0][0].affiliations.find(s=>affiliations.includes(s));
    if (lead) bio[0] = '第一作者 ' + first + ' 署名' + display(lead) + '。';
    const others=affiliations.filter(a=>a!==lead);
    const list = others.slice(0,3).map(display).join('、').replaceAll('、 ','、');
    if (others.length) bio.push((lead?'其他署名单位包括':'论文署名单位包括') + list +
      (others.length>3?(/[A-Za-z]$/.test(list)?' 等':'等'):'') + '。');
  }
  if (signed?.corresponding && authors.filter(a=>a===signed.corresponding).length===1)
    bio.push('通讯作者为 '+signed.corresponding+'。');
  const prior = (career?.authors ?? []).flatMap(person => {
    if (!firstDate || authors.filter(a=>a===person.name).length!==1) return [];
    const matches = career?.identities?.filter(i=>i.name===person.name) ?? [];
    return person.works.filter(w=>w.date < firstDate && w.position>0 && w.title.length<=116 &&
      (matches.length===1 && w.indexUrl || person.matching && /^https:\/\/arxiv\.org\/abs\/\d{4}\.\d{4,5}v\d+$/.test(w.url)))
      .map(work=>({ name: person.name, work }));
  }).sort((a,b)=>Number(b.name===first)-Number(a.name===first) ||
    Number(b.work.position===1)-Number(a.work.position===1) || (b.work.citations??0)-(a.work.citations??0))[0];
  if (prior) {
    const {name,work}=prior;
    const position = work.position===1 ? '第一作者' : '第 '+work.position+' 作者';
    bio.push(name+' 是 '+work.date.slice(0,4)+' 年论文《'+work.title+'》的'+position+'。');
  }
  return { affiliations, text:bio.join(' '), prior:prior?.work.url };
}
