//go:build windows

package main

import "syscall"

var (
	kernel32           = syscall.NewLazyDLL("kernel32.dll")
	setConsoleOutputCP = kernel32.NewProc("SetConsoleOutputCP")
	setConsoleCP       = kernel32.NewProc("SetConsoleCP")
)

// Windows 控制台默认代码页是 936（GBK），Go 输出的是 UTF-8，
// 不切换会显示乱码。这里统一改成 65001。
func initConsole() {
	_, _, _ = setConsoleOutputCP.Call(65001)
	_, _, _ = setConsoleCP.Call(65001)
}