const { answerFromResponse } = require('../src/main/llm');
console.log('parse1:', JSON.stringify(answerFromResponse({ choices: [{ message: { content: '{"answer": "United States"}' } }] })));
console.log('parse2:', JSON.stringify(answerFromResponse({ choices: [{ message: { content: '{"answer":"United States"}' } }] })));
