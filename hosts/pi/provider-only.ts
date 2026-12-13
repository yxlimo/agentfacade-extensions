// pi 子进程 provider-only 入口：只注册 agentfacade provider，不带其余能力。
//
// hermes 兜底子进程用 --no-extensions 起 pi，再用 -e 显式带入本入口；
// 全量工厂（index.ts）会连会话头钩子、/agentfacade 命令与轮询一起带进来，
// 子进程的工具面靠 --tools/--exclude-tools 收口，多挂能力等于把写面带回来。
// 本入口只做 registerProviderOnly 这一面：拉一次清单、注册 provider、
// refreshModels 交回上一次清单。网关不可达时不注册、不抛。
import { registerProviderOnly, type PiExtensionApi, type PluginOptions } from "./index.ts";

export default async function facadeProviderOnly(pi: PiExtensionApi, options: PluginOptions = {}): Promise<void> {
	await registerProviderOnly(pi, options);
}
