<template>
	<view class="fix-top-window">
		<view class="uni-header">
			<view class="uni-group">
				<view class="status-tabs">
					<view v-for="tab in tabs" :key="tab.value" class="status-tab"
						:class="{ active: status === tab.value }" @click="switchStatus(tab.value)">
						{{ tab.text }}
					</view>
				</view>
				<button class="uni-button" type="primary" size="mini" @click="load">刷新</button>
			</view>
		</view>

		<view class="uni-container">
			<uni-table :loading="loading" border stripe emptyText="没有符合条件的骑手申请">
				<uni-tr>
					<uni-th align="center" width="130">昵称</uni-th>
					<uni-th align="center" width="130">真实姓名</uni-th>
					<uni-th align="center" width="190">学号</uni-th>
					<uni-th align="center" width="110">学籍截图</uni-th>
					<uni-th align="center" width="140">手机号</uni-th>
					<uni-th align="center" width="160">申请时间</uni-th>
					<uni-th align="center" width="100">状态</uni-th>
					<uni-th align="center" width="110">信誉分</uni-th>
					<uni-th align="center" width="120">审核时间</uni-th>
					<uni-th align="center" width="320">操作</uni-th>
				</uni-tr>
				<uni-tr v-for="item in list" :key="item._id">
					<uni-td align="center">{{ item.nickname || '-' }}</uni-td>
					<uni-td align="center">{{ item.real_name || '-' }}</uni-td>
					<uni-td align="center">
						<!-- 学号必须完整显示：15 位连写不换行，下面再给一行分段（学年/学院专业/班级学号） -->
						<view v-if="item.student_no" class="stu-cell">
							<text class="stu-no">{{ item.student_no }}</text>
							<text class="stu-parts">{{ item.student_no_display }}</text>
						</view>
						<text v-else class="stu-bad">未填写</text>
					</uni-td>
					<uni-td align="center">
						<view v-if="item.student_proof_thumb" class="proof-cell" @click="openProof(item)">
							<image :src="item.student_proof_thumb" class="proof-thumb" mode="aspectFill" />
							<text class="proof-link">看大图</text>
						</view>
						<text v-else-if="item.student_proof" class="proof-link" @click="openProof(item)">查看</text>
						<text v-else class="proof-missing">未上传</text>
					</uni-td>
					<uni-td align="center">{{ item.mobile || '-' }}</uni-td>
					<uni-td align="center">{{ formatTime(item.rider_apply_time) }}</uni-td>
					<uni-td align="center">
						<text :class="['rider-tag', 'rider-' + item.rider_status]">{{ item.rider_status_text }}</text>
					</uni-td>
					<uni-td align="center">
						<view class="credit-cell">
							<text :class="['credit-score', 'credit-' + item.credit_level_key]">{{ item.credit_score }}</text>
							<text class="credit-level">{{ item.credit_level }}</text>
						</view>
					</uni-td>
					<uni-td align="center">{{ formatTime(item.rider_review_time) }}</uni-td>
					<uni-td align="center">
						<view class="uni-group">
							<button v-if="item.rider_status !== 2" class="uni-button" size="mini" type="primary"
								@click="approve(item)">通过</button>
							<button v-if="item.rider_status !== 3" class="uni-button" size="mini" type="warn"
								@click="reject(item)">拒绝</button>
							<button v-if="item.rider_status === 2" class="uni-button" size="mini" type="default"
								@click="openCredit(item)">改信誉分</button>
							<button v-if="item.rider_status === 2" class="uni-button" size="mini" type="default"
								@click="openCreditLogs(item)">信誉记录</button>
							<text v-if="item.rider_status === 3" class="reject-reason">{{ item.rider_reject_reason || '已拒绝' }}</text>
						</view>
					</uni-td>
				</uni-tr>
			</uni-table>

			<view class="uni-pagination-box">
				<uni-pagination show-icon :page-size="pageSize" v-model="page" :total="total"
					@change="onPageChanged" />
			</view>
		</view>

		<!-- 改信誉分 -->
		<uni-popup ref="creditPopup" type="center">
			<view class="credit-box" v-if="creditTarget">
				<view class="credit-title">修改骑手信誉分</view>
				<view class="credit-sub">
					{{ creditTarget.real_name || creditTarget.nickname }} · 当前 {{ creditTarget.credit_score }} 分（{{ creditTarget.credit_level }}）
				</view>

				<view class="credit-edit">
					<button class="credit-step" size="mini" @click="stepCredit(-5)">-5</button>
					<input class="credit-input" type="number" v-model="creditForm.score" />
					<button class="credit-step" size="mini" @click="stepCredit(5)">+5</button>
				</view>
				<view class="credit-hint">0-100 分，默认 100。改分会计入操作记录，并出现在骑手自己的信誉记录里。</view>

				<input class="credit-reason" type="text" v-model="creditForm.reason"
					placeholder="调整原因（可选，最多 100 字）" />

				<view class="credit-actions">
					<button class="uni-button" size="mini" @click="closeCredit">取消</button>
					<button class="uni-button" size="mini" type="primary" :loading="creditSaving"
						@click="saveCredit">保存</button>
				</view>
			</view>
		</uni-popup>

		<!-- 信誉分记录（带订单） -->
		<uni-popup ref="creditLogsPopup" type="center">
			<view class="logs-box" v-if="creditLogTarget">
				<view class="credit-title">信誉记录 · {{ creditLogTarget.real_name || creditLogTarget.nickname }}</view>
				<view class="credit-sub">当前 {{ creditLogTarget.credit_score }} 分（{{ creditLogTarget.credit_level }}）</view>
				<scroll-view scroll-y class="logs-scroll">
					<view v-if="!creditLogs.length" class="logs-empty">暂无信誉分调整记录</view>
					<view v-for="log in creditLogs" :key="log._id" class="log-item">
						<view class="log-top">
							<text class="log-type">{{ log.type_text }}</text>
							<text :class="['log-delta', log.delta > 0 ? 'up' : 'down']">{{ log.delta_text }}</text>
						</view>
						<text v-if="log.task_title" class="log-order">
							订单：{{ log.task_title }}<text v-if="log.task_id" class="log-task-id">（{{ log.task_id }}）</text>
						</text>
						<text class="log-reason">{{ log.reason || '未填写原因' }}</text>
						<text class="log-time">{{ log.time_text }} · {{ log.before_score }} → {{ log.after_score }}</text>
					</view>
				</scroll-view>
				<view class="credit-actions">
					<button class="uni-button" size="mini" @click="closeCreditLogs">关闭</button>
				</view>
			</view>
		</uni-popup>
	</view>
</template>

<script>
	const api = () => uniCloud.importObject('xyyx-admin', { customUI: true })

	export default {
		data() {
			return {
				tabs: [
					{ text: '待审核', value: 1 },
					{ text: '已通过', value: 2 },
					{ text: '已拒绝', value: 3 },
					{ text: '全部', value: 0 }
				],
				status: 1,
				list: [],
				total: 0,
				page: 1,
				pageSize: 20,
				loading: false,
				creditTarget: null,
				creditForm: { score: '', reason: '' },
				creditSaving: false,
				creditLogTarget: null,
				creditLogs: []
			}
		},
		onLoad() {
			this.load()
		},
		onShow() {
			this.load()
		},
		methods: {
			async load() {
				this.loading = true
				try {
					const res = await api().listRiders({
						status: this.status,
						page: this.page,
						pageSize: this.pageSize
					})
					if (res.code !== 0) throw new Error(res.msg)
					this.list = res.data.list || []
					this.total = res.data.total || 0
				} catch (e) {
					uni.showToast({ title: e.message || '加载失败', icon: 'none' })
				} finally {
					this.loading = false
				}
			},
			switchStatus(v) {
				this.status = v
				this.page = 1
				this.load()
			},
			onPageChanged(e) {
				this.page = e.current
				this.load()
			},
			approve(item) {
				uni.showModal({
					title: '通过骑手审核',
					content: `确认通过 ${item.real_name || item.nickname} 的骑手申请？`,
					success: async (r) => {
						if (!r.confirm) return
						await this.review(item, 'approve', '')
					}
				})
			},
			reject(item) {
				uni.showModal({
					title: '拒绝骑手申请',
					editable: true,
					placeholderText: '填写拒绝原因（可选）',
					content: '',
					success: async (r) => {
						if (!r.confirm) return
						await this.review(item, 'reject', (r.content || '').trim())
					}
				})
			},
			async review(item, action, reason) {
				try {
					const res = await api().reviewRider({
						userId: item._id,
						action,
						reason
					})
					if (res.code !== 0) throw new Error(res.msg)
					uni.showToast({ title: res.msg || '操作成功', icon: 'success' })
					this.load()
				} catch (e) {
					uni.showToast({ title: e.message || '操作失败', icon: 'none' })
				}
			},
			openCredit(item) {
				this.creditTarget = item
				this.creditForm = { score: String(item.credit_score), reason: '' }
				this.$refs.creditPopup.open()
			},
			closeCredit() {
				this.$refs.creditPopup.close()
				this.creditTarget = null
			},
			stepCredit(delta) {
				const n = Number(this.creditForm.score)
				const base = Number.isFinite(n) ? n : 100
				this.creditForm.score = String(Math.min(100, Math.max(0, base + delta)))
			},
			async saveCredit() {
				if (!this.creditTarget || this.creditSaving) return
				const raw = String(this.creditForm.score || '').trim()
				if (!/^\d+$/.test(raw)) {
					uni.showToast({ title: '信誉分要填 0-100 的整数', icon: 'none' })
					return
				}
				const score = Number(raw)
				if (score < 0 || score > 100) {
					uni.showToast({ title: '信誉分要在 0-100 之间', icon: 'none' })
					return
				}
				this.creditSaving = true
				try {
					const res = await api().setRiderCredit({
						userId: this.creditTarget._id,
						score,
						reason: String(this.creditForm.reason || '').trim()
					})
					if (res.code !== 0) throw new Error(res.msg)
					uni.showToast({ title: res.msg || '已保存', icon: 'success' })
					this.closeCredit()
					this.load()
				} catch (e) {
					uni.showToast({ title: e.message || '保存失败', icon: 'none' })
				} finally {
					this.creditSaving = false
				}
			},
			async openCreditLogs(item) {
				this.creditLogTarget = item
				this.creditLogs = []
				this.$refs.creditLogsPopup.open()
				try {
					const res = await api().listCreditLogs({ userId: item._id, limit: 50 })
					if (res.code !== 0) throw new Error(res.msg)
					this.creditLogs = (res.data && res.data.list) || []
				} catch (e) {
					uni.showToast({ title: e.message || '加载失败', icon: 'none' })
				}
			},
			closeCreditLogs() {
				this.$refs.creditLogsPopup.close()
				this.creditLogTarget = null
			},
			formatTime(ts) {
				const n = Number(ts)
				if (!n) return '-'
				const d = new Date(n)
				const p = (v) => String(v).padStart(2, '0')
				return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
			},
			/**
			 * 看学籍截图。
			 * 先用列表里的缩略图立刻弹出（无等待），再后台拉原图替换——
			 * 缩略图是客户端压的，小字可能糊；审核核对学号姓名要看原图。
			 */
			async openProof(item) {
				const thumb = item.student_proof_thumb || ''
				if (thumb) uni.previewImage({ urls: [thumb] })
				uni.showLoading({ title: '加载原图', mask: false })
				try {
					const res = await api().readRiderProof({ userId: item._id })
					const url = res && res.code === 0 && res.data && res.data.dataUri
					if (url) uni.previewImage({ urls: [url], current: url })
					else if (!thumb) uni.showToast({ title: (res && res.msg) || '没有截图', icon: 'none' })
				} catch (e) {
					if (!thumb) uni.showToast({ title: (e && e.message) || '原图加载失败', icon: 'none' })
				} finally {
					uni.hideLoading()
				}
			}
		}
	}
</script>

<style lang="scss">
	.status-tabs {
		display: flex;
		gap: 8px;
	}
	.status-tab {
		padding: 6px 14px;
		border-radius: 16px;
		background: #f2f2f7;
		color: #4a4a4a;
		font-size: 13px;
		cursor: pointer;
	}
	.status-tab.active {
		background: #007aff;
		color: #fff;
	}
	.rider-tag {
		display: inline-block;
		padding: 2px 8px;
		border-radius: 10px;
		font-size: 12px;
	}
	.rider-0 { background: #f2f2f7; color: #8e8e93; }
	.rider-1 { background: #fff7e6; color: #ad6800; }
	.rider-2 { background: #e8f8ee; color: #1a7f37; }
	.rider-3 { background: #ffecec; color: #c62828; }
	.reject-reason {
		font-size: 12px;
		color: #c62828;
	}
	/* 学号：等宽字体 + 不换行，15 位必须完整露出来 */
	.stu-cell {
		display: flex;
		flex-direction: column;
		align-items: center;
		line-height: 1.35;
	}
	.stu-no {
		font-family: Menlo, Consolas, 'Courier New', monospace;
		font-size: 13px;
		font-weight: 600;
		letter-spacing: 0.3px;
		white-space: nowrap;
		word-break: keep-all;
		color: #1c1c1e;
	}
	.stu-parts {
		font-size: 11px;
		color: #909399;
		white-space: nowrap;
	}
	.stu-bad {
		font-size: 12px;
		color: #c62828;
	}
	/* 学籍截图缩略图：竖版手机截图，给一个窄高的框 */
	.proof-cell {
		display: flex;
		flex-direction: column;
		align-items: center;
		cursor: pointer;
	}
	.proof-thumb {
		width: 54px;
		height: 72px;
		border-radius: 4px;
		border: 1px solid #e5e5ea;
		background: #f2f2f7;
	}
	.proof-link {
		margin-top: 4px;
		font-size: 12px;
		color: #007aff;
		cursor: pointer;
	}
	.proof-missing {
		font-size: 12px;
		color: #c62828;
	}
	/* 信誉分 */
	.credit-cell {
		display: flex;
		flex-direction: column;
		align-items: center;
		line-height: 1.3;
	}
	.credit-score {
		font-size: 18px;
		font-weight: 700;
		color: #1c1c1e;
	}
	.credit-score.credit-excellent { color: #1a7f37; }
	.credit-score.credit-good { color: #1677ff; }
	.credit-score.credit-normal { color: #ad6800; }
	.credit-score.credit-bad { color: #c62828; }
	.credit-level {
		font-size: 11px;
		color: #909399;
	}
	.credit-box,
	.logs-box {
		width: 480px;
		max-width: 90vw;
		background: #fff;
		border-radius: 10px;
		padding: 24px;
	}
	.credit-title {
		font-size: 18px;
		font-weight: 600;
		margin-bottom: 8px;
	}
	.credit-sub {
		font-size: 13px;
		color: #606266;
		margin-bottom: 16px;
	}
	.credit-edit {
		display: flex;
		align-items: center;
		gap: 12px;
		margin-bottom: 10px;
	}
	.credit-step {
		width: 54px;
		flex-shrink: 0;
	}
	.credit-input {
		flex: 1;
		height: 44px;
		line-height: 44px;
		text-align: center;
		font-size: 24px;
		font-weight: 700;
		border: 1px solid #dcdfe6;
		border-radius: 6px;
	}
	.credit-hint {
		font-size: 12px;
		color: #909399;
		line-height: 1.6;
		margin-bottom: 12px;
	}
	.credit-reason {
		height: 38px;
		line-height: 38px;
		padding: 0 12px;
		border: 1px solid #dcdfe6;
		border-radius: 6px;
		font-size: 13px;
		margin-bottom: 16px;
	}
	.credit-actions {
		display: flex;
		justify-content: flex-end;
		gap: 10px;
	}
	.logs-scroll {
		max-height: 380px;
		border: 1px solid #f0f0f0;
		border-radius: 6px;
		margin-bottom: 16px;
	}
	.logs-empty {
		padding: 32px 0;
		text-align: center;
		color: #909399;
		font-size: 13px;
	}
	.log-item {
		padding: 12px 14px;
		border-bottom: 1px solid #f5f5f5;
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.log-item:last-child { border-bottom: none; }
	.log-top {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	.log-type { font-size: 13px; font-weight: 600; color: #303133; }
	.log-delta { font-size: 18px; font-weight: 700; }
	.log-delta.up { color: #1a7f37; }
	.log-delta.down { color: #c62828; }
	.log-order { font-size: 12px; color: #606266; word-break: break-all; }
	.log-task-id { color: #a8abb2; }
	.log-reason { font-size: 12px; color: #606266; }
	.log-time { font-size: 11px; color: #a8abb2; }
</style>
