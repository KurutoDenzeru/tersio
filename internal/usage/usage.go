// Package usage reads Tersio's usage database and builds the dashboard's agent stats.
package usage

import (
	"database/sql"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	_ "modernc.org/sqlite"

	"github.com/KurutoDenzeru/tersio/internal/config"
)

// DBPath is the shared usage database.
func DBPath() string { return filepath.Join(config.Home(), "usage.db") }

func cutoffFor(rangeKey string) int64 {
	now := time.Now()
	switch rangeKey {
	case "1h":
		return now.Add(-time.Hour).UnixMilli()
	case "24h", "":
		return now.Add(-24 * time.Hour).UnixMilli()
	case "7d":
		return now.AddDate(0, 0, -7).UnixMilli()
	case "30d":
		return now.AddDate(0, 0, -30).UnixMilli()
	case "90d":
		return now.AddDate(0, 0, -90).UnixMilli()
	default:
		return 0
	}
}

func emptyRow(key, provider string) map[string]any {
	return map[string]any{
		"key": key, "provider": provider,
		"input": int64(0), "output": int64(0), "cacheRead": int64(0), "cacheWrite": int64(0), "total": int64(0),
		"costMix":  map[string]any{"input": nil, "output": nil, "cacheRead": nil, "cacheWrite": nil, "total": 0},
		"requests": int64(0), "failed": int64(0), "errorRate": 0.0, "cacheRate": 0.0, "costUsd": 0.0,
		"unpricedRequests": int64(0), "avgDurationMs": 0.0, "avgTtftMs": 0.0, "avgTokensPerSecond": 0.0,
		"firstTs": nil, "lastTs": nil, "models": 0,
	}
}

func addRow(row map[string]any, input, output, cacheRead, cacheWrite int64, usd float64, failed bool, dur, ttft float64, ts int64) {
	row["input"] = row["input"].(int64) + input
	row["output"] = row["output"].(int64) + output
	row["cacheRead"] = row["cacheRead"].(int64) + cacheRead
	row["cacheWrite"] = row["cacheWrite"].(int64) + cacheWrite
	row["total"] = row["total"].(int64) + input + output + cacheRead + cacheWrite
	row["requests"] = row["requests"].(int64) + 1
	row["costUsd"] = row["costUsd"].(float64) + usd
	if failed {
		row["failed"] = row["failed"].(int64) + 1
	}
	if dur > 0 {
		row["avgDurationMs"] = row["avgDurationMs"].(float64) + dur
	}
	if ttft > 0 {
		row["avgTtftMs"] = row["avgTtftMs"].(float64) + ttft
	}
	if row["firstTs"] == nil || ts < row["firstTs"].(int64) {
		row["firstTs"] = ts
	}
	if row["lastTs"] == nil || ts > row["lastTs"].(int64) {
		row["lastTs"] = ts
	}
}

func finishRow(row map[string]any, durations, ttfts int64) map[string]any {
	requests := row["requests"].(int64)
	if requests > 0 {
		failed := row["failed"].(int64)
		row["errorRate"] = float64(failed) / float64(requests)
	}
	if durations > 0 {
		row["avgDurationMs"] = row["avgDurationMs"].(float64) / float64(durations)
	}
	if ttfts > 0 {
		row["avgTtftMs"] = row["avgTtftMs"].(float64) / float64(ttfts)
	}
	return row
}

// bucket is one time slice of the series and hour-of-day charts.
type bucket struct {
	ts       int64
	requests int64
	errors   int64
	tokens   int64
	cost     float64
}

func (b *bucket) add(tokens int64, cost float64, failed bool) {
	b.requests++
	b.tokens += tokens
	b.cost += cost
	if failed {
		b.errors++
	}
}

func (b *bucket) row() map[string]any {
	return map[string]any{
		"ts": b.ts, "hour": int(b.ts), "requests": b.requests, "errors": b.errors,
		"tokens": b.tokens, "costUsd": b.cost,
	}
}

// Agent builds the /api/agent payload for one range. It returns nil when no database exists.
func Agent(rangeKey string) map[string]any {
	path := DBPath()
	if _, err := os.Stat(path); err != nil {
		return nil
	}
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
	if err != nil {
		return nil
	}
	defer db.Close()
	cutoff := cutoffFor(rangeKey)
	rows, err := db.Query(
		"SELECT m.t, m.model, m.i, m.o, m.d, m.tf, m.cr, m.cw, m.usd, m.st, m.h, m.p, m.cwd, f.path "+
			"FROM messages m LEFT JOIN files f ON f.id = m.file_id WHERE m.t >= ? ORDER BY m.t DESC",
		cutoff,
	)
	if err != nil {
		return nil
	}
	defer rows.Close()

	overall := emptyRow("", "")
	byModel := map[string]map[string]any{}
	byProvider := map[string]map[string]any{}
	byProject := map[string]map[string]any{}
	recent := []map[string]any{}
	buckets := map[int64]*bucket{}
	hours := map[int]*bucket{}
	errorCounts := map[string]int{}
	var errorRows []map[string]any
	var durs, ttfts int64
	first, last := int64(0), int64(0)
	count := int64(0)

	for rows.Next() {
		var tsNull, inputNull, outputNull, cacheReadNull, cacheWriteNull sql.NullFloat64
		var modelNull, stopNull, hostNull, providerNull, cwdNull, pathNull sql.NullString
		var durNull, ttftNull, usdNull sql.NullFloat64
		if err := rows.Scan(&tsNull, &modelNull, &inputNull, &outputNull, &durNull, &ttftNull,
			&cacheReadNull, &cacheWriteNull, &usdNull, &stopNull, &hostNull, &providerNull, &cwdNull, &pathNull); err != nil {
			continue
		}
		sessionFile := pathNull.String
		// SQLite stores these columns as REAL, so read them as floats and round to whole units.
		ts, input, output := int64(tsNull.Float64), int64(inputNull.Float64), int64(outputNull.Float64)
		cacheRead, cacheWrite := int64(cacheReadNull.Float64), int64(cacheWriteNull.Float64)
		model, stopReason, host, provider, cwd := modelNull.String, stopNull.String, hostNull.String, providerNull.String, cwdNull.String
		dur, ttft, usd := durNull.Float64, ttftNull.Float64, usdNull.Float64
		count++
		failed := stopReason != "completed" && stopReason != "ok" && stopReason != ""
		if first == 0 || ts < first {
			first = ts
		}
		if ts > last {
			last = ts
		}
		if dur > 0 {
			durs++
		}
		if ttft > 0 {
			ttfts++
		}
		addRow(overall, input, output, cacheRead, cacheWrite, usd, failed, dur, ttft, ts)
		if byModel[model] == nil {
			byModel[model] = emptyRow(model, provider)
		}
		addRow(byModel[model], input, output, cacheRead, cacheWrite, usd, failed, dur, ttft, ts)
		if byProvider[provider] == nil {
			byProvider[provider] = emptyRow(provider, provider)
		}
		addRow(byProvider[provider], input, output, cacheRead, cacheWrite, usd, failed, dur, ttft, ts)
		project := cwd
		if project == "" {
			project = "(none)"
		}
		if byProject[project] == nil {
			byProject[project] = emptyRow(project, "")
		}
		addRow(byProject[project], input, output, cacheRead, cacheWrite, usd, failed, dur, ttft, ts)
		bucketAt := (ts / 3600000) * 3600000
		if buckets[bucketAt] == nil {
			buckets[bucketAt] = &bucket{ts: bucketAt}
		}
		buckets[bucketAt].add(input+output+cacheRead+cacheWrite, usd, failed)
		hour := time.UnixMilli(ts).Hour()
		if hours[hour] == nil {
			hours[hour] = &bucket{ts: int64(hour)}
		}
		hours[hour].add(input+output+cacheRead+cacheWrite, usd, failed)
		if failed {
			errorCounts[stopReason]++
			if len(errorRows) < 100 {
				errorRows = append(errorRows, map[string]any{
					"ts": ts, "provider": provider, "model": model, "project": cwd,
					"stopReason": stopReason, "host": host, "costUsd": usd,
				})
			}
		}
		if len(recent) < 100 {
			recent = append(recent, map[string]any{
				"ts": ts, "provider": provider, "model": model, "project": cwd,
				"input": input, "output": output, "cacheRead": cacheRead, "cacheWrite": cacheWrite,
				"totalTokens": input + output + cacheRead + cacheWrite, "costUsd": usd,
				"unpriced": usd == 0, "durationMs": dur, "ttftMs": ttft,
				"stopReason": stopReason, "errorMessage": nil, "agentType": "", "sessionFile": sessionFile,
				"entryId": "", "host": host,
			})
		}
	}
	finishRow(overall, durs, ttfts)
	overall["firstTs"], overall["lastTs"] = first, last
	models := make([]map[string]any, 0, len(byModel))
	for _, row := range byModel {
		models = append(models, finishRow(row, durs, ttfts))
	}
	providers := make([]map[string]any, 0, len(byProvider))
	for _, row := range byProvider {
		providers = append(providers, finishRow(row, durs, ttfts))
	}
	projects := make([]map[string]any, 0, len(byProject))
	for _, row := range byProject {
		projects = append(projects, finishRow(row, durs, ttfts))
	}
	series := make([]map[string]any, 0, len(buckets))
	for _, b := range buckets {
		series = append(series, b.row())
	}
	sort.Slice(series, func(i, j int) bool { return series[i]["ts"].(int64) < series[j]["ts"].(int64) })
	hourly := make([]map[string]any, 0, len(hours))
	for _, b := range hours {
		hourly = append(hourly, b.row())
	}
	sort.Slice(hourly, func(i, j int) bool { return hourly[i]["hour"].(int) < hourly[j]["hour"].(int) })
	groups := make([]map[string]any, 0, len(errorCounts))
	for signature, count := range errorCounts {
		groups = append(groups, map[string]any{"signature": signature, "count": count})
	}
	if errorRows == nil {
		errorRows = []map[string]any{}
	}
	empty := []any{}
	return map[string]any{
		"available": count > 0, "range": rangeKey, "bucketMs": 3600000,
		"cutoff": cutoff, "generatedAt": time.Now().UnixMilli(),
		"overall": overall, "byModel": models, "byProvider": providers, "byProject": projects,
		"byAgentType": empty, "series": series, "seriesByProvider": empty, "modelSeries": empty,
		"modelPerformance": empty, "hourOfDay": hourly, "topModels": models, "recent": recent,
		"errorGroups": groups, "errorModels": empty, "traces": empty, "tools": empty,
		"toolsByModel": empty, "toolSeries": empty, "usageSeries": empty, "windowInsights": empty,
		"providerHourly": empty, "errors": errorRows,
		"rtk": map[string]any{"measured": false}, "tokenfold": map[string]any{"measured": false},
		"requestStats": map[string]any{"total": count, "failed": overall["failed"]},
	}
}

// Hosts returns the host names found in the database.
func Hosts() []string {
	path := DBPath()
	if _, err := os.Stat(path); err != nil {
		return nil
	}
	db, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
	if err != nil {
		return nil
	}
	defer db.Close()
	rows, err := db.Query("SELECT DISTINCT h FROM messages WHERE h IS NOT NULL AND h != '' ORDER BY h")
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var name string
		if rows.Scan(&name) == nil && strings.TrimSpace(name) != "" {
			out = append(out, name)
		}
	}
	return out
}
