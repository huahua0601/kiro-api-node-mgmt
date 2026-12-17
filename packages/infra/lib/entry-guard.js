// CloudFront Function（viewer request），运行在统一出口的边缘节点。
// 1. 只放行推理接口的路径，其余一律 404（管理接口和原生界面不对外）。
// 2. 浏览器的跨域预检（OPTIONS）直接在边缘应答，不转发到节点：这样即使没有节点在服务，
//    浏览器也能发出真正的请求并看到 503 等状态码，而不是一个看不出原因的跨域错误。
var ALLOWED_METHODS = 'GET, POST, PUT, DELETE, OPTIONS, PATCH';
var DEFAULT_ALLOWED_HEADERS =
  'Content-Type, Authorization, x-api-key, anthropic-version, anthropic-beta, x-goog-api-key, Model-Provider, X-Requested-With, Accept, Origin';

function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var lower = uri.toLowerCase();
  var allowed = uri.indexOf('/v1/') === 0 || uri.indexOf('/v1beta/') === 0 || uri.indexOf('/claude-kiro-oauth/') === 0;
  var tricky = lower.indexOf('..') !== -1 || lower.indexOf('%2e') !== -1 || lower.indexOf('\\') !== -1 || lower.indexOf('%5c') !== -1;
  if (!allowed || tricky) {
    return {
      statusCode: 404,
      statusDescription: 'Not Found',
      headers: { 'content-type': { value: 'application/json' }, 'cache-control': { value: 'no-store' } },
      body: { encoding: 'text', data: '{"error":{"message":"Not found","type":"not_found"}}' },
    };
  }
  if (request.method === 'OPTIONS' && request.headers['access-control-request-method']) {
    // 预检里声明的请求头原样放行（Authorization 不能用通配符 * 放行，必须点名）
    var requested = request.headers['access-control-request-headers'];
    var allowHeaders = requested && requested.value && requested.value.length <= 1000 ? requested.value : DEFAULT_ALLOWED_HEADERS;
    return {
      statusCode: 204,
      statusDescription: 'No Content',
      headers: {
        'access-control-allow-origin': { value: '*' },
        'access-control-allow-methods': { value: ALLOWED_METHODS },
        'access-control-allow-headers': { value: allowHeaders },
        'access-control-max-age': { value: '86400' },
        'cache-control': { value: 'no-store' },
      },
    };
  }
  return request;
}
