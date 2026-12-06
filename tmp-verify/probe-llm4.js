const { answerWithLlm } = require('../src/main/llm');
const p = require('./profile.json');
// give the model sensible custom answers so it can respond without guessing
p.customAnswers = {
  country: 'United States',
  'How did you hear about this job': 'LinkedIn',
  'work authorization': 'I am authorized to work in the US and do not need sponsorship',
  gender: 'Prefer not to answer',
  race: 'Prefer not to answer',
  veteran: 'I am not a protected veteran',
  disability: 'Prefer not to answer',
  'hybrid role': 'Yes, I acknowledge the hybrid role and can come into the office four days a week',
};
(async () => {
  for (const [label, type] of [
    ['Country', 'select'],
    ['How did you hear about this job?', 'select'],
    ['Are you currently eligible to work legally in the United States of America?', 'select'],
    ['I identify my gender as:', 'select'],
    ['Why do you want to work at Chime?', 'textarea'],
  ]) {
    const a = await answerWithLlm({ label, type }, p, p.llm);
    console.log(`${label} -> ${JSON.stringify(a)}`);
  }
})();
