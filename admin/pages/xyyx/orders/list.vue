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
				<input class="uni-search" type="text" v-model="keyword" @confirm="search"
					placeholder="搜索订单标题 / 订单号 / 发布人 / 骑手" />
				<button class="uni-button" type="default" size="mini" @click="search">搜索</button>
				<button class="uni-button" type="primary" size="mini" @click="load">刷新</button>
			</view>
		</view>

		<view class="uni-container">
			<view class="notice">
				<text class="notice-title">订单记录 · 和骑手信誉分联动</text>
				<text class="notice-desc">
					骑手主动放弃订单会自动扣 2 分信誉分，后台改分也会留记录。
					点每行的「信誉记录」可以看这一单对骑手信誉分的具体影响。
				</text>
			</view>

			<uni-table :loading="loading" border stripe emptyText="没有符合条件的订单">
				<uni-tr>
					<uni-th align="center" width="210">订单</uni-th>
					<uni-th align="center" width="90">类型</uni-th>
					<uni-th align="center" width="110">状态</uni-th>
					<uni-th align="center" width="130">发布人</uni-th>
					<uni-th align="center" width="150">骑手</uni-th>
					<uni-th align="center" width="100">信誉分</uni-th>
					<uni-th align="center" width="100">金额</uni-th>
					<uni-th align="center" width="160">创建时间</uni-th>
					<uni-th align="center" width="130">操作</uni-th>
				</uni-tr>
				<uni-tr v-for="item in list" :key="item._id">
					<uni-td align="left">
						<view class="order-cell">
							<text class="order-title">{{ item.title || '（无标题）' }}</text>
							<text class="order-id">{{ item._id }}</text>
						</view>
					</uni-td>
					<uni-td align="center">{{ item.type_text }}</uni-td>
					<uni-td align="center">
						<text :class="['status-tag', 'status-' + item.status]">{{ item.status_text }}</text>
						<text v-if="item.abandon_reason" class="sub-reason">放弃：{{ item.abandon_reason }}</text>
						<text v-else-if="item.cancel_reason" class="sub-reason">取消：{{ item.cancel_reason }}</text>
					</uni-td>
					<uni-td align="center">{{ item.publisher_nickname || '-' }}</uni-td>
					<uni-td align="center">
						<view v-if="item.runner_id" class="runner-cell">
							<text class="runner-name">{{ item.runner_real_name || item.runner_nickname }}</text>
							<text v-if="item.runner_mobile" class="runner-mobile">{{ item.runner_mobile }}</text>
						</view>
						<text v-else class="muted">未接单</text>
					</uni-td>
					<uni-td align="center">
						<view v-if="item.runner_id" class="credit-cell">
							<text :class="['credit-score', 'credit-' + item.runner_credit_level_key]">{{ item.runner_credit_score }}</text>
							<text class="credit-level">{{ item.runner_credit_level }}</text>
						</view>
						<text v-else class="muted">-</text>
					</uni-td>
					<uni-td align="center">
						<text class="amount">¥{{ item.amount }}</text>
						<text v-if="item.refund > 0" class="refund">已退 ¥{{ item.refund }}</text>
					</uni-td>
					<uni-td align="center">{{ formatTime(item.create_time) }}</uni-td>
					<uni-td align="center">
						<button class="uni-button" size="mini" type="default" @click="openLogs(item)">信誉记录</button>
					</uni-td>
				</uni-tr>
			</uni-table>

			<view class="uni-pagination-box">
				<uni-pagination show-icon :page-size="pageSize" v-model="page" :total="total" @change="onPageChanged" />
			</view>
		</view>

		<uni-popup ref="logsPopup" type="center">
			<view class="logs-box" v-if="logTarget">
				<view class="logs-title">信誉记录 · {{ logTarget.title }}</view>
				<view class="logs-sub" v-if="logTarget.runner_id">
					骑手：{{ logTarget.runner_real_name || logTarget.runner_nickname }} · 当前 {{ logTarget.runner_credit_score }} 分（{{ logTarget.runner_credit_level }}）
				</view>
				<view class="logs-sub" v-else>这一单还没有骑手接单，不会有骑手信誉分变动。</view>

				<scroll-view scroll-y class="logs-scroll">
					<view v-if="!logs.length" class="logs-empty">本单暂无信誉分变动</view>
					<view v-for="log in logs" :key="log._id" class="log-item">
						<view class="log-top">
							<text class="log-type">{{ log.type_text }}</text>
							<text :class="['log-delta', log.delta > 0 ? 'up' : 'down']">{{ log.delta_text }}</text>
						</view>
						<text class="log-reason">{{ log.reason || '未填写原因' }}</text>
						<text class="log-time">{{ log.time_text }} · {{ log.before_score }} → {{ log.after_score }}</text>
					</view>
				</scroll-view>

				<view class="logs-actions">
					<button class="uni-button" size="mini" @click="closeLogs">关闭</button>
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
					{ text: '全部', value: 0 },
					{ text: '待接单', value: 1 },
					{ text: '进行中', value: 2 },
					{ text: '已完成', value: 3 },
					{ text: '已取消', value: 4 },
					{ text: '售后中', value: 5 }
				],
				status: 0,
				keyword: '',
				list: [],
				total: 0,
				page: 1,
				pageSize: 20,
				loading: false,
				logTarget: null,
				logs: []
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
					const res = await api().listOrders({
						status: this.status,
						keyword: this.keyword,
						page: this.page,
						pageSize: this.pageSize
					})
					if (res.code !== 0) throw new Error(res.msg)
					this.list = (res.data && res.data.list) || []
					this.total = (res.data && res.data.total) || 0
				} catch (e) {
					uni.showToast({ title: e.message || '加载失败', icon: 'none' })
				} finally {
					this.loading = false
				}
			},
			search() {
				this.page = 1
				this.load()
			},
			switchStatus(v) {
				this.status = v
				this.page = 1
				this.load()
			},
			onPageChanged(e) {
				this.page = (e && e.current) || 1
				this.load()
			},
			async openLogs(item) {
				this.logTarget = item
				this.logs = []
				this.$refs.logsPopup.open()
				try {
					const res = await api().listCreditLogs({ taskId: item._id, limit: 50 })
					if (res.code !== 0) throw new Error(res.msg)
					this.logs = (res.data && res.data.list) || []
				} catch (e) {
					uni.showToast({ title: e.message || '加载失败', icon: 'none' })
				}
			},
			closeLogs() {
				this.$refs.logsPopup.close()
				this.logTarget = null
			},
			formatTime(ts) {
				const n = Number(ts)
				if (!n) return '-'
				const d = new Date(n)
				const p = (v) => String(v).padStart(2, '0')
				return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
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
	.notice {
		margin: 12px 0 18px;
		padding: 14px 18px;
		background: #eef7ff;
		border: 1px solid #cfe6ff;
		border-radius: 8px;
	}
	.notice-title {
		display: block;
		font-size: 14px;
		font-weight: 600;
		color: #1677ff;
		margin-bottom: 6px;
	}
	.notice-desc {
		display: block;
		font-size: 12px;
		line-height: 1.7;
		color: #4a6272;
	}
	.order-cell {
		display: flex;
		flex-direction: column;
		gap: 2px;
		text-align: left;
	}
	.order-title {
		font-size: 13px;
		color: #1c1c1e;
		font-weight: 600;
	}
	.order-id {
		font-family: Menlo, Consolas, 'Courier New', monospace;
		font-size: 11px;
		color: #a8abb2;
		word-break: break-all;
	}
	.status-tag {
		display: inline-block;
		padding: 2px 8px;
		border-radius: 10px;
		font-size: 12px;
	}
	.status-1 { background: #fff7e6; color: #ad6800; }
	.status-2 { background: #e8f1ff; color: #1677ff; }
	.status-3 { background: #e8f8ee; color: #1a7f37; }
	.status-4 { background: #f2f2f7; color: #8e8e93; }
	.status-5 { background: #ffecec; color: #c62828; }
	.sub-reason {
		display: block;
		margin-top: 2px;
		font-size: 11px;
		color: #c62828;
	}
	.runner-cell {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 1px;
	}
	.runner-name {
		font-size: 13px;
		color: #1c1c1e;
	}
	.runner-mobile {
		font-family: Menlo, Consolas, 'Courier New', monospace;
		font-size: 11px;
		color: #909399;
	}
	.credit-cell {
		display: flex;
		flex-direction: column;
		align-items: center;
		line-height: 1.3;
	}
	.credit-score {
		font-size: 18px;
		font-weight: 700;
	}
	.credit-score.credit-excellent { color: #1a7f37; }
	.credit-score.credit-good { color: #1677ff; }
	.credit-score.credit-normal { color: #ad6800; }
	.credit-score.credit-bad { color: #c62828; }
	.credit-level {
		font-size: 11px;
		color: #909399;
	}
	.amount {
		font-size: 13px;
		font-weight: 600;
		color: #1c1c1e;
	}
	.refund {
		display: block;
		margin-top: 2px;
		font-size: 11px;
		color: #c62828;
	}
	.muted {
		color: #b1b3b8;
		font-size: 12px;
	}
	.logs-box {
		width: 480px;
		max-width: 90vw;
		background: #fff;
		border-radius: 10px;
		padding: 24px;
	}
	.logs-title {
		font-size: 18px;
		font-weight: 600;
		margin-bottom: 8px;
	}
	.logs-sub {
		font-size: 13px;
		color: #606266;
		margin-bottom: 16px;
		line-height: 1.6;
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
	.log-reason { font-size: 12px; color: #606266; }
	.log-time { font-size: 11px; color: #a8abb2; }
	.logs-actions {
		display: flex;
		justify-content: flex-end;
	}
</style>
