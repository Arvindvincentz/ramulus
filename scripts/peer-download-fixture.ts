// The Node and browser probes share the same scheduling and percentile
// calculation. Validate each complete file separately after timing the batch.
export async function measureDownloads<T>(
  batch: readonly T[],
  download: (file: T, signal: AbortSignal) => Promise<Blob>,
  read: () => Promise<number>,
  fixedCadence: boolean,
) {
  const started = performance.now();
  const timings: number[] = [];
  const ended: number[] = [];
  const deadline = AbortSignal.timeout(85_000);
  let busy = true;
  const jobs = batch.map(async (item) => {
    const blob = await download(item, deadline);
    ended.push(Math.round(performance.now() - started));
    return { blob, item };
  });
  const requests = Promise.all(jobs).finally(() => {
    busy = false;
  });
  void requests.catch(() => {});
  const samples: Promise<number>[] = [];
  while (busy) {
    await new Promise<void>((done) => setTimeout(done, fixedCadence ? 250 : 40));
    if (!busy) break;
    const sample = read();
    if (fixedCadence) {
      samples.push(sample);
      void sample.catch(() => {});
    } else timings.push(await sample);
  }
  const files = await requests;
  timings.push(...(await Promise.all(samples)));
  const ordered = [...timings].sort((a, b) => a - b);
  const p95 = ordered[Math.ceil(ordered.length * 0.95) - 1];
  const totalMs = ended.at(-1);
  if (p95 === undefined || totalMs === undefined) throw new Error("No concurrent measurements");
  return {
    files,
    metrics: {
      totalMs,
      ended,
      reads: timings.length,
      firstReadMs: timings[0],
      p50: ordered[Math.ceil(ordered.length * 0.5) - 1],
      p95,
      worst: ordered.at(-1),
      verifiedBytes: files.reduce((acc, { blob }) => acc + blob.size, 0),
    },
  };
}
