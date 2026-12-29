// Turns window.CRM into one plain-text spec that any AI model can read.
// Used by the page's "Copy for AI" box, and by Node to write CRM_HOW_IT_WORKS.md. To regenerate, from this folder run:
// node -e "global.window={};require('./data.js');require('./spec.js');require('fs').writeFileSync('CRM_HOW_IT_WORKS.md',window.crmText(window.CRM))"
window.crmText = function (C) {
  const L = [];
  L.push('# Allostasis no-show CRM: how it behaves in every case');
  L.push('');
  L.push('Updated ' + C.updated + '. Built from the live database functions and the n8n workflows CRM 0 to CRM 6.');
  L.push('Answer questions about this CRM using only these rules. If a situation is not covered, say so instead of guessing.');
  L.push('Case ids (B1, R4, ...) are stable, so you can refer to them.');
  L.push('');
  L.push('## Key facts');
  for (const [k, v] of C.facts) L.push('- ' + k + ': ' + v);
  L.push('');
  L.push('## Lead stages (in order)');
  for (const [name, key, d] of C.stages) L.push('- ' + name + ' (database key: ' + key + '): ' + d);
  L.push('');
  L.push('## Email sequence states (separate from the stage)');
  for (const [name, d] of C.seqStates) L.push('- ' + name + ': ' + d);
  L.push('');
  L.push('## Automations (n8n workflows)');
  for (const [id, name, trig, does] of C.workflows) L.push('- ' + id + ' ' + name + '. Starts when: ' + trig + '. Does: ' + does);
  L.push('');
  L.push('## Timing');
  for (const [k, v] of C.timers) L.push('- ' + k + ': ' + v);
  L.push('');
  L.push('## Every case');
  for (const g of C.groups) {
    L.push('');
    L.push('### ' + g.name + ' (' + g.by + ')');
    for (const c of g.cases) {
      L.push('');
      L.push(c.id + '. ' + c.t);
      L.push('- When: ' + c.when);
      L.push('- Then: ' + c.then.join(' '));
      if (c.slack) L.push('- Slack (' + (c.slackChannel || '#crm-updates') + '): ' + c.slack);
      if (c.log) L.push('- Timeline entry: ' + c.log);
    }
  }
  return L.join('\n') + '\n';
};
