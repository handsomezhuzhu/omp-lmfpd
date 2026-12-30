tern.command({
    id = "detect",
    title = "lmfpd 模型指纹检测",
    description = "打开 OMP 渠道和模型选择器，确认采样模式后开始检测",
    icon = "terminal",
    run = function(cx)
        local _, err = cx.layout:tab({
            name = "lmfpd",
            launch = { command = "omp --no-session --offline --lmfpd" },
        })
        if err then
            cx:toast("error", "无法启动 lmfpd", err)
        end
    end,
})
