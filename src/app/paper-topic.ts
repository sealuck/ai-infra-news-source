// Retrieval rules decide whether the paper is eligible. Use a narrower or
// different display category only if both title and contribution support it.
export function paperTopic(proposed: string, title: unknown, abstract: unknown, available: Set<string>) {
  if (typeof title !== 'string' || typeof abstract !== 'string') return proposed;
  const method = abstract.split(/(?<=[.!?])\s+/).filter(sentence =>
    /\b(?:we|our|this (?:paper|work))\b.{0,60}\b(?:present|propose|build|introduce|design|develop|show|construct|describe|demonstrate)\w*\b/i.test(sentence));
  if (['compiler/codegen','compiler/agent-tuning','compiler/lowering'].includes(proposed)
    && available.has('compiler') && /\bmeta[- ]?compiler\b/i.test(title)
    && method.some(s => /\b(?:build|generate|construct|create)\w*\s+(?:(?:an?|the|optimizing|new|reusable|optimising)\s+){0,4}compiler\b/i.test(s)))
    return 'compiler';
  if (['runtime/serving','compiler','compiler/codegen','compiler/scheduling'].includes(proposed)
    && available.has('compiler/graph') && /\b(?:mega[- ]?kernel|persistent kernel)\b/i.test(title)
    && /\bfus(?:ing|ion|ed|e)\b/i.test(title)
    && method.some(s => /\bfus(?:es?|ing|ion|ed)\b.{1,220}\b(?:one|a|single)\s+(?:persistent\s+)?(?:mega[- ]?)?kernel\b/i.test(s)))
    return 'compiler/graph';
  return proposed;
}
