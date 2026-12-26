export type Transfer = {
  id: string; kind: string; name: string; state: string; done: number; total?: number;
  rate?: number; eta?: number; stamp?: number; baseline?: number;
};

export function sampleTransfers(next: Transfer[], previous: Transfer[], now: number): Transfer[] {
  const byId = new Map(previous.map(job => [job.id, job]));
  return next.map(job => {
    const last = byId.get(job.id);
    if (!last || last.name !== job.name || last.state !== "进行中" || job.state !== last.state ||
        job.done < last.done || last.stamp == null || last.baseline == null || now - last.stamp > 15000)
      return {...job, stamp:now, baseline:job.done};
    if (job.done === last.done || now <= last.stamp)
      return {...job, stamp:last.stamp, baseline:last.baseline, rate:now-last.stamp < 4000 ? last.rate : undefined};
    const rate = Math.round((job.done-last.baseline)*1000 / (now-last.stamp));
    const eta = rate && job.total && job.total > job.done ? Math.ceil((job.total-job.done)/rate) : undefined;
    return {...job, stamp:now, baseline:job.done, rate, eta};
  });
}
export function formatBytes(bytes: number): string {
  if (!bytes) return "0 B";
  const i = Math.min(3, Math.floor(Math.log(bytes)/Math.log(1024)));
  return (bytes/1024**i).toFixed(i ? 1 : 0) + [" B"," KiB"," MiB"," GiB"][i];
}
