require('dotenv').config();
(async () => {
  const r = await fetch('https://api.openai.com/v1/models', {
    headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY }
  });
  console.log('status:', r.status);
  console.log((await r.text()).slice(0, 400));
})();
