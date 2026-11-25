/**
 * 登录态与会话清理
 *
 * 解决两个问题：
 *   1. token 7 天过期后，页面只弹一句「登录状态已过期」，但「我的」页没有重新登录入口，
 *      用户只能自己找到「退出登录」再登。这里统一识别 401 并给一次重新登录引导。
 *   2. 退出登录/换账号时，上一个人在本地留下的地址、搜索历史、协议同意记录还在，
 *      换号后会串数据。统一在这里清干净。
 */

const LOGIN_PAGE = '/uni_modules/uni-id-pages/pages/login/login-withoutpwd'

/** 只在本地缓存里、跟账号有关、登出必须清掉的 key */
const ACCOUNT_KEYS = [
  'uniIdToken',
  'token',
  'userInfo',
  'lifeData',
  'last_origin',
  'last_destination',
  'searchHistory',
  'myOrdersFilter',
  'agreed_version',
  'uni-id-pages-userInfo'
]

let prompting = false

export function clearAccountStorage() {
  ACCOUNT_KEYS.forEach((key) => {
    try {
      uni.removeStorageSync(key)
    } catch (e) {}
  })
}

/** 当前页是不是登录页，避免在登录页上再弹一次「去登录」 */
function onLoginPage() {
  try {
    const pages = getCurrentPages()
    const cur = pages[pages.length - 1]
    const route = (cur && (cur.route || cur.__route__)) || ''
    return route.indexOf('login-') >= 0
  } catch (e) {
    return false
  }
}

/**
 * 统一 401 处理：清掉本地登录态，弹一次「重新登录」。
 * 不直接 reLaunch，避免用户正在填的表单被清掉；登录成功返回后页面自己会刷新。
 */
export function handleAuthError(res) {
  if (!res || Number(res.code) !== 401) return false
  if (prompting) return true
  prompting = true
  clearAccountStorage()
  if (onLoginPage()) {
    prompting = false
    return true
  }
  uni.showModal({
    title: '登录已过期',
    content: '为了安全，需要重新登录一次。已经填好的内容不会丢失。',
    showCancel: false,
    confirmText: '重新登录',
    success: () => {
      prompting = false
      uni.navigateTo({
        url: LOGIN_PAGE + '?type=wechat',
        fail: () => {
          uni.reLaunch({ url: LOGIN_PAGE })
        }
      })
    },
    fail: () => {
      prompting = false
    }
  })
  return true
}

/**
 * 启动时校验 token：有效则续期并写回，失效则清掉本地登录态。
 * 网络异常不踢人（可能只是刚好没网），只有明确的 token 失效才清。
 */
export async function refreshLoginToken() {
  const token = uni.getStorageSync('uniIdToken') || uni.getStorageSync('token')
  if (!token) return false
  try {
    const uniIdCo = uniCloud.importObject('uni-id-co', { customUI: true })
    const res = await uniIdCo.refreshToken()
    if (res && res.errCode) throw res
    const newToken = res && res.newToken
    if (newToken && newToken.token) {
      uni.setStorageSync('uniIdToken', newToken.token)
      uni.setStorageSync('token', newToken.token)
    }
    return true
  } catch (e) {
    const msg = ((e && (e.errMsg || e.message)) || '') + ' ' + ((e && e.errCode) || '')
    const expired = /token|登录|3020[23]|account-closed|账号已注销/i.test(msg)
    if (expired) {
      clearAccountStorage()
    }
    return false
  }
}
