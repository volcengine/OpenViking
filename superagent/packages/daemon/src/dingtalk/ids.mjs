// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

export const dingTalkIdValue = value => typeof value === 'string' && /^[A-Za-z0-9+/=$@_][A-Za-z0-9+/=$@_.:-]{0,255}$/.test(value);
export const DWS_DIRECT = 'user_im_message_receive_o2o';
