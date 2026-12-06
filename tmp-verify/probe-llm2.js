const { answerWithLlm } = require('../src/main/llm');
const p = require('./profile.json');
(async () => {
  for (const [label, type] of [['Country', 'select'], ['Why do you want to work at Chime?', 'textarea'], ['How did you hear about this job?', 'select']]) {
    const a = await answerWithLlm({ label, type }, p, p.llm);
    console.log(`${label} -> ${JSON.stringify(a)}`);
  }
})();
