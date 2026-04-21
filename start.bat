@echo off
chcp 65001 >nul
title إقامة المحمي A6 - السيرفر
color 0A
echo.
echo  ============================================
echo      إقامة المحمي A6 - بدء تشغيل السيرفر
echo  ============================================
echo.

where node >nul 2>nul
if %errorlevel% neq 0 (
  color 0C
  echo  [خطأ] Node.js غير مثبت!
  echo.
  echo  قم بتحميل Node.js من:
  echo  https://nodejs.org
  echo  ثم أعد تشغيل هذا الملف.
  echo.
  pause
  exit /b 1
)

echo  [OK] Node.js موجود
echo.
echo  جاري تشغيل السيرفر...
echo.
node server.js
echo.
pause
