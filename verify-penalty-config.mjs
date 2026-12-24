// Verify only the non-secret template mapping. Never contact the send API during builds.
if (process.env.VERCEL_ENV === 'production') {
  const channel = process.env.SOLAPI_CHANNEL_ID || process.env.SOLAPI_PF_ID;
  if (channel !== 'KA01PF260629141952572WzjyUMjOvNA'
    || process.env.SOLAPI_TEMPLATE_ID_POINT_PENALTY !== 'KA01TP261223023935707ExVnk6HCZrh') {
    throw new Error('Beyond-OS 상벌점 누적 안내의 운영 채널과 승인 템플릿 ID를 확인하세요.');
  }
  console.log('Beyond-OS point_penalty verified: approved channel and template matched.');
}
