import { useState } from "react";
import { createPortal } from "react-dom";
import type { Job } from "../../shared/types";
import { ProsePreview } from "../studio/dialogs";
import { Button, Dialog, formatWords } from "../ui";

/** 两份候选并排看。多于两份时各栏自己选 */
export function Compare({ jobs, original, onPick, onClose }: { jobs: Job[]; original: string; onPick: (jobId: string) => void; onClose: () => void }) {
  const last = jobs.length - 1;
  const [sides, setSides] = useState([jobs[last - 1]!.id, jobs[last]!.id]);
  // 放到 body 下，不留在编辑器里
  return createPortal(
    <Dialog title="并排对比" onClose={onClose} wide>
      {original && <p className="original"><b>原文</b>{original}</p>}
      <div className="versus">
        {sides.map((id, side) => {
          const job = jobs.find((j) => j.id === id) ?? jobs[side]!;
          return (
            <section key={side}>
              <h3>
                {jobs.length > 2 ? (
                  <select aria-label={side ? "右边看哪一份" : "左边看哪一份"} value={job.id} onChange={(e) => setSides(sides.map((s, i) => (i === side ? e.target.value : s)))}>
                    {jobs.map((j, i) => <option key={j.id} value={j.id}>第 {i + 1} 份：{j.modelLabel}</option>)}
                  </select>
                ) : job.modelLabel}
                <span>{formatWords(job.wordCount)}</span>
              </h3>
              <ProsePreview body={job.text ?? ""} />
              <Button kind="primary" onClick={() => onPick(job.id)}>选这一份</Button>
            </section>
          );
        })}
      </div>
    </Dialog>,
    document.body,
  );
}
