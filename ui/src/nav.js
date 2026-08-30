// 跨页跳转助手。测试控制台的探测粒度是「模型级」（网关按路由优先级自己
// 选 provider），所以预选只到模型为止。预选值经 sessionStorage 传递——
// hash 路由带参要处理转义/解析，不值当；TestConsolePage 挂载时读取并清除。
export function goTest(model) {
  sessionStorage.setItem('llgw_test_prefill', model);
  window.location.hash = 'test';
}
