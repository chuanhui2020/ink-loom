import { SUMMARY_WARNINGS, type SummaryResult } from "../../shared/types";

export const summaryMessage: Record<SummaryResult, string> = {
  saved: "卷摘要已保存。",
  withChanges: "章摘要和故事变化已保存。",
  noChanges: "章摘要已保存。这次没有可自动写入的人物或伏笔变化，手工记录已保留。",
  budget: "预算只够写章摘要。摘要已保存，人物和伏笔记录保持原样。",
  invalid: "章摘要已保存。模型返回的故事变化缺失、格式有误或编号不符，原记录已保留。",
  storyChanged: "章摘要已保存。生成期间前文或故事记录有变动，这次提取的变化未采用。",
  skipped: "生成期间正文、摘要或目录有变动。这次生成的摘要未采用。",
};

export const summaryWarning = (result?: SummaryResult | null) =>
  !!result && SUMMARY_WARNINGS.includes(result);
