// The public report is always evaluated against the current internal decision.
// A failed lookup must not re-expose an excluded image or suppress the report itself.
export async function shareablePlanners(db, rows) {
  const photos = (rows || []).filter(row => row?.id);
  if (!photos.length) return [];
  try {
    const { data, error } = await db.from('planner_reviews')
      .select('planner_id').in('planner_id', photos.map(row => row.id)).eq('rating', 'X');
    if (error || !Array.isArray(data)) throw new Error('planner visibility unavailable');
    const excluded = new Set(data.map(item => item.planner_id));
    return photos.filter(row => !excluded.has(row.id));
  } catch {
    console.warn('플래너 평가를 확인하지 못해 이번 리포트에서 사진을 제외했습니다.');
    return [];
  }
}

export async function readShareablePlanner(db, session) {
  if (!session?.student_id || !session?.session_date) return null;
  const { data, error } = await db.from('planner_photos')
    .select('id,file_path,photo_url,rotation,file_name,memo')
    .eq('student_id', session.student_id).eq('planner_date', session.session_date).maybeSingle();
  if (error || !data) return null;
  const [photo] = await shareablePlanners(db, [data]);
  return photo || null;
}
