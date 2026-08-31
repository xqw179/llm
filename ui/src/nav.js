// 跨页跳转助手。路由页默认跳到模型级测试；测试控制台也支持在该模型路由内
// 逐个定向验证 provider。预选值经 sessionStorage 传递——hash 路由带参要处理
// 转义/解析，不值当；TestConsolePage 挂载时读取并清除。
export function goTest(model) {
  sessionStorage.setItem('llgw_test_prefill', model);
  window.location.hash = 'test';
}
