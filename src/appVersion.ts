// 运行中的程序版本。Vite 在构建 / 测试时把 package.json 的 version 注入
// __OFFEARLY_VERSION__，关于页与新建库都读 APP_VERSION，不再各写一份。
declare const __OFFEARLY_VERSION__: string

export const APP_VERSION = `OffEarly ${__OFFEARLY_VERSION__}`
