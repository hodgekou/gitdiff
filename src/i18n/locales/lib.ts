// Text produced by the pure helpers in src/lib (format, operation, settingsSchema).
import { defineMessages } from "../index.ts";

export const m = defineMessages({
  "zh-CN": {
    // format.ts — relative time
    justNow: "刚刚",
    minutesAgo: "{n} 分钟前",
    hoursAgo: "{n} 小时前",
    dayAgo: "{n} 天前",
    daysAgo: "{n} 天前",

    // operation.ts — in-progress operation names
    opMerge: "合并",
    opRebase: "Rebase",
    opCherryPick: "Cherry-pick",
    opRevert: "Revert",
    opAm: "git am（应用补丁）",
    opBisect: "bisect",
    opAbort: "中止",
    opEndBisect: "结束 bisect",

    // settingsSchema.ts — custom editor validation
    editorNoName: "请填写名称",
    editorNameTooLong: "名称不能超过 {max} 个字符",
    editorNoCommand: "请填写命令路径",
    editorBadCommand: "命令路径无效",
    editorNotAbsolute: "命令必须是绝对路径",
    editorTooManyArgs: "参数不能超过 {max} 个",
    editorBadArgs: "参数无效",
  },
  en: {
    justNow: "just now",
    minutesAgo: "{n} min ago",
    hoursAgo: "{n} hr ago",
    dayAgo: "{n} day ago",
    daysAgo: "{n} days ago",

    opMerge: "merge",
    opRebase: "rebase",
    opCherryPick: "cherry-pick",
    opRevert: "revert",
    opAm: "git am (apply patches)",
    opBisect: "bisect",
    opAbort: "Abort",
    opEndBisect: "End bisect",


    editorNoName: "Enter a name",
    editorNameTooLong: "The name can't be longer than {max} characters",
    editorNoCommand: "Enter the command path",
    editorBadCommand: "Invalid command path",
    editorNotAbsolute: "The command must be an absolute path",
    editorTooManyArgs: "No more than {max} arguments",
    editorBadArgs: "Invalid arguments",
  },
});
