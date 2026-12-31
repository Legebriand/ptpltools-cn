import { readFileSync } from 'node:fs';
// Compact field tables from the local decomp analysis (proto-schema.json subset).
// Used only for schema-aware debug summaries, drift checks and injection checks;
// the passive wire decoder keeps working without this data if fields change.
/** Field-name/type table subset derived from client decomp metadata. */
export const FIELD_TABLES = {
  'Proto.PacketHead': {1:['packetId','v'],2:['rpcId','v'],3:['clientSequenceId','v'],5:['enetIsReliable','v'],6:['sentMs','v'],11:['userId','v'],12:['userIp','v'],13:['userSessionId','v'],21:['recvTimeMs','v'],22:['rpcBeginTimeMs','v'],23:['extMap','map'],24:['senderAppId','v'],25:['senderLoad','v'],26:['spanContextStr','b'],31:['sourceService','v'],32:['targetService','v'],33:['serviceAppIdMap','map'],34:['isSetGameThread','v'],35:['gameThreadIndex','v'],36:['dispatchId','v'],37:['worldId','v']},
  'Proto.UseItemReq': {1:['itemGuid','v'],2:['itemNum','v'],3:['sceneId','v'],100:['detail','m:Proto.UseItemCropPlantParam'],101:['detail','m:Proto.UseItemWateringCanParam'],102:['detail','m:Proto.UseItemInsectRepellentParam'],103:['detail','m:Proto.UseItemCropFertilizerParam'],104:['detail','m:Proto.UseItemFavorBoxParam']},
  'Proto.UseItemRsp': {1:['retcode','v'],2:['req','m:Proto.UseItemReq']},
  'Proto.MapPlayAttackReq': {1:['playGUID','v'],2:['handEquipGUID','v'],3:['objGUID','v'],4:['faceDir','v'],5:['dropPosType','v'],6:['attackDir','v'],7:['tooltype','v'],8:['objOutIndex','v'],9:['backTrue','v'],10:['mypos','m:Proto.Pos'],11:['attackType','v'],12:['actionFail','v'],13:['damage','v'],14:['posInList','rm:Proto.Pos'],15:['posOutList','rm:Proto.Pos'],16:['attackAngle','v'],17:['isFromNpc','v'],18:['scarecrowEntityGuid','v']},
  'Proto.MapPlayAttackRsp': {1:['retcode','v'],2:['playGUID','v'],3:['handEquipGUID','v'],4:['objGUID','v']},
  'Proto.ProtoFreqLimitNotify': {1:['retcode','v'],2:['cmdId','v']},
  'Proto.ProtoLimitConfigNotify': {1:['callLimitMap','map']},
  'Proto.DailyObtainItemNotify': {1:['itemConfigId','v'],2:['countBeforeObtain','v'],3:['countPostObtain','v'],4:['starLevel','v'],5:['itemGuid','v'],6:['colorVariantId','v']},
  'Proto.PlayerBagDataChangeNotify': {2:['bagType','b'],3:['operationListNew','rm:Proto.PlayerBagItemOperaion'],4:['bagManagerType','b']},
  'Proto.PlayerBagItemOperaion': {1:['operation','m:Proto.ItemOperation'],2:['changeParam','m:Proto.ItemChangeParams']},
  'Proto.ItemOperation': {1:['item','m:Proto.Item'],2:['fromCount','v'],3:['targetCount','v']},
  'Proto.Item': {1:['conFigID','v'],2:['gUID','v'],3:['nameID','s'],4:['count','v'],5:['makeGUID','v'],6:['pos','v'],7:['durable','v'],8:['isTakeOn','v'],9:['p1','v'],10:['p2','v'],11:['inRoomID','v'],12:['p3','v'],13:['limitSlot','v'],14:['starLevel','v'],15:['sizeScale','d'],16:['sellPrice','v'],17:['createTime','v'],18:['expireTime','v'],19:['sourceId','v'],20:['colorVariantId','v'],21:['activityId','v'],1001:['extension','b'],1002:['extension','m:Proto.PackageExtension'],1003:['extension','m:Proto.FoodExtension'],1004:['extension','m:Proto.NpcHouseAnchorExtension'],1005:['extension','m:Proto.PhotoInfo'],1006:['extension','m:Proto.PlantInfo'],1007:['extension','b'],1008:['extension','b'],1009:['extension','b'],1010:['extension','m:Proto.DestructibleHandheldInfo'],1011:['extension','m:Proto.CreatureTankInfo'],1012:['extension','m:Proto.ItemFurnitureDyeingInfo'],2000:['attachEntityInfo','m:Proto.ItemFunctionAreaInfo'],2001:['souvenirOpt','b'],2002:['npcSpecialInteractOpt','m:Proto.NpcSpecialInteractExtension'],2003:['playerPhotoOpt','m:Proto.ItemPlayerPhotoExtension'],2004:['creatureTankOpt','m:Proto.ItemCreatureTankExtension'],2005:['giftBoxOpt','m:Proto.ItemGiftBoxExtension'],2006:['cropMarketUpOpt','m:Proto.ItemCropMarketUpExtension']},
  'Proto.ItemChangeParams': {1:['reason','b'],2:['extraDisplayItems','rm:Proto.IdCountPair'],101:['detail','b'],102:['detail','b'],103:['detail','m:Proto.ItemChangeCookParams'],104:['detail','m:Proto.ItemChangeTimeDiaryDonationParams'],105:['detail','b'],106:['detail','b']},
  'Proto.CookFinishBatchReq': {1:['stoveGuid','v'],2:['ingredientDataList','rm:Proto.CookFinishIngredientData'],3:['recipeId','v'],4:['isFreeMode','v']},
  'Proto.CookFinishBatchRsp': {1:['retcode','v'],2:['req','m:Proto.CookFinishBatchReq'],3:['resultList','rm:Proto.CookFinishBatchResult']},
  'Proto.CookFinishBatchResult': {1:['resultFood','m:Proto.RewardItemData'],2:['extraInfo','m:Proto.CookExtraInfo']},
  'Proto.CookExtraInfo': {1:['isFirstTime','v'],2:['isLearned','v'],3:['isOverCooked','v'],4:['isFullyProficient','v'],5:['starLevel','v'],6:['isFirstPerfect','v'],7:['recipeId','v'],8:['clientReport','m:Proto.CookClientReport'],9:['isPerfectByFullyProficient','v'],10:['flavorBitMask','v'],11:['itemGuid','v'],12:['flavorType','b'],13:['isGreatSuccess','v'],14:['isStirUpgrade','v'],15:['outputRecipeId','v'],16:['outputType','b']},
  'Proto.CookFinishIngredientData': {1:['normalGuidCountList','rm:Proto.GuidCountPair']},
  'Proto.GuidCountPair': {1:['guid','v'],2:['count','v']},
  'Proto.AllCookRecipeDataNotify': {1:['dataList','rm:Proto.CookRecipe']},
  'Proto.CookRecipeDataChangeNotify': {1:['reason','b'],2:['data','m:Proto.CookRecipe']},
  'Proto.CookRecipe': {1:['id','v'],2:['isLearned','v'],3:['proficiency','v'],4:['cookCount','v'],5:['isFullyProficient','v'],6:['isPerfectEver','v'],7:['bonusAccelerationFactor','d'],8:['discoveredIngredientIndexList','rv'],9:['dailyProficiencyProgress','m:Proto.CountProgress'],10:['isCookwareDiscovered','v'],11:['cookRecipeType','b'],12:['lastCookFailConfigIdList','rv'],13:['stoveConfigId','v'],14:['lastSelectedIngredientConfigIdList','rv'],15:['isCollected','v'],16:['lastSelectedIngredientList','rm:Proto.CookSlotIngredientIdList']},
  'Proto.MultiNpcShopSellListNotify': {1:['npcID','v'],2:['itemPriceMap','map'],3:['sceneOwerItemIDList','rv']},
  'Proto.PlaySellReq': {1:['itemNub','map'],2:['npcConfigId','v']},
  'Proto.PlaySellRsp': {1:['retcode','v'],2:['req','m:Proto.PlaySellReq']},
  'Proto.FoodQuickBarNotify': {1:['dataList','rm:Proto.FoodQuickBarSlotData']},
  'Proto.FoodQuickBarSetReq': {1:['dataList','rm:Proto.FoodQuickBarSlotData']},
  'Proto.FoodQuickBarSlotData': {1:['index','v'],2:['guid','v']},
  'Proto.StaminaChangeNotify': {1:['changeValue','v'],2:['newValue','v'],3:['playerUid','v'],4:['limit','v'],5:['foodItemId','v'],6:['reason','b']},
  'Proto.ScenePointTransportReq': {1:['pointId','v'],2:['pointGuid','v']},
  'Proto.ScenePointTransportRsp': {1:['retcode','v'],2:['pointId','v'],3:['fromPoint','m:Proto.TransportPointData'],4:['toPoint','m:Proto.TransportPointData'],5:['req','m:Proto.ScenePointTransportReq']},
  'Proto.SceneEscapeStuckRsp': {1:['retcode','v']},
  'Proto.SelfEnterSceneNotify': {1:['sceneData','m:Proto.SceneAllData'],2:['changeIdList','rv']},
  'Proto.CreateEntitiesNotify': {1:['entityList','rm:Proto.EntityData'],2:['sceneIndex','m:Proto.SceneIndex']},
  'Proto.DestroyEntitiesNotify': {1:['entityGuidList','rv'],2:['sceneIndex','m:Proto.SceneIndex'],3:['opPlayerUid','v']},
  'Proto.SceneLoadingDoneRsp': {1:['retcode','v'],2:['req','m:Proto.SceneLoadingDoneReq']},
  'Proto.RewardItemData': {1:['itemConfigId','v'],2:['count','v'],1001:['detail','b'],1002:['detail','m:Proto.CropPlantInfo'],1003:['detail','m:Proto.FoodInfo'],1004:['detail','m:Proto.PlantInfo'],1005:['detail','m:Proto.NpcHouseAnchorInfo'],1006:['detail','m:Proto.PhotoInfo'],1007:['detail','m:Proto.DestructibleHandheldInfo'],1008:['detail','m:Proto.CreatureTankInfo'],1009:['detail','b'],2000:['sizeScaleOpt','b'],2001:['attachEntityInfo','m:Proto.ItemFunctionAreaInfo'],2002:['playerPhotoOpt','m:Proto.ItemPlayerPhotoExtension'],2003:['giftBoxOpt','m:Proto.ItemGiftBoxExtension'],2004:['cropMarketUpOpt','m:Proto.ItemCropMarketUpExtension']},
  'Proto.EntityData': {1:['guid','v'],2:['sceneType','v'],3:['configId','v'],4:['location','m:Proto.LocationData'],5:['state','v'],6:['hp','v'],7:['behaviorId','v'],8:['count','v'],9:['fileHash','v'],11:['outDataMap','map'],13:['isLock','v'],14:['outConfigId','v'],19:['gadgetState','v'],20:['sizeScale','d'],21:['isAllowedPickup','v'],22:['isStatePersistent','v'],23:['authorityGroupId','v'],24:['authorityUid','v'],25:['gadgetBits','v'],26:['clientConfigId','v'],28:['attachToGuid','v'],31:['level','v'],33:['levelTimeTickS','v'],34:['attachedEntityMakeIdMap','map'],35:['createTimeS','v'],37:['editorGuid','v'],38:['portalComponent','m:Proto.EntityPortalComponent'],39:['slotsData','m:Proto.EntitySlotsData'],40:['treeInfo','m:Proto.TreeInfo'],42:['plantInfo','m:Proto.CropPlantInfo'],43:['isFreezeByTask','v'],44:['dropItem','m:Proto.RewardItemData'],45:['isDroppedByPlayer','v'],46:['colorId','v'],47:['entitySize','m:Proto.EntitySize'],48:['droppedPlayerUid','v'],49:['ownership','m:Proto.Ownership'],50:['isDetached','v'],51:['clientTmpGuid','v'],52:['clientGuid','v'],53:['isClientAuthorityLocked','v'],54:['chestInfo','m:Proto.EntityChestInfo'],55:['lockInfo','m:Proto.EntityLockInfo'],56:['entityFurnitureInfo','m:Proto.EntityFurnitureInfo'],57:['version','v'],58:['isDigCostEcologyValue','v'],59:['opPlayerUid','v'],60:['mysteryBoxPeriodId','v'],61:['isFishKing','v'],62:['spawnLocation','m:Proto.LocationData'],63:['seasonGradient','m:Proto.SeasonGradientInfo'],64:['flowerInfo','m:Proto.FlowerEntityInfo'],65:['snowballInfo','m:Proto.SnowballEntityInfo'],66:['snowmanInfo','m:Proto.SnowmanEntityInfo'],67:['clientPlaneSrc','v'],68:['spawnedByContainerGuid','v'],69:['activityId','v'],70:['expireTime','v'],71:['activityGadgetInfo','m:Proto.ActivityGadgetEntityInfo'],72:['actionStartTime','v'],73:['sourceType','b'],101:['detail','m:Proto.GadgetInfo'],102:['detail','m:Proto.NpcHouseEntityInfo'],104:['detail','m:Proto.PitBuriedItemInfo'],105:['detail','m:Proto.NpcCaravanEntityInfo'],106:['detail','m:Proto.FunctionAreaInfo'],107:['detail','m:Proto.EntityCookwareInfo'],108:['detail','m:Proto.EntityPlanetTreeInfo'],109:['detail','m:Proto.EntityTeleportInfo'],110:['detail','m:Proto.SnowballTargetEntityInfo'],200:['carParkOpt','m:Proto.EntityCarParkInfo'],300:['spatialZoneOpt','m:Proto.EntitySpatialZone'],400:['storeOpt','m:Proto.EntityStoreData'],501:['furnitureOpt','m:Proto.EntityDiceInfo'],502:['furnitureOpt','m:Proto.EntityChronographInfo'],503:['furnitureOpt','m:Proto.EntityCounterInfo'],504:['furnitureOpt','m:Proto.EntityStallInfo'],505:['furnitureOpt','b'],506:['furnitureOpt','m:Proto.EntityAlarmInfo'],600:['stellarSeaOpt','m:Proto.EntityStellarSeaPortal'],601:['stellarSeaOpt','m:Proto.EntityStellarSeaStar'],602:['stellarSeaOpt','m:Proto.EntityStellarSeaGate'],603:['stellarSeaOpt','m:Proto.EntityStellarSeaStation'],700:['gamePlayOpt','m:Proto.EntityGamePlayInfo'],701:['gamePlayOpt','m:Proto.LanternGroupInfo'],702:['gamePlayOpt','m:Proto.RiddleLanternInfo'],800:['stellarSeaStarDewdropOpt','m:Proto.EntityStellarSeaStarDewdrop'],900:['friendSouvenirOpt','b'],1000:['fertilizerBinOpt','m:Proto.EntityFertilizerBinInfo'],1100:['cropCareRecordOpt','m:Proto.EntityCropCareRecordInfo'],1200:['playerPhotoOpt','m:Proto.EntityPlayerPhotoInfo'],1300:['roomRegionOpt','m:Proto.EntityRoomRegionInfo'],1400:['creatureTankOpt','m:Proto.Item'],1500:['bestieRitualOpt','m:Proto.BestieRitualEntityInfo'],1600:['ebpDataOpt','m:Proto.EbpDataInfo'],1700:['foodOpt','m:Proto.EntityFoodData']},
  'Proto.SceneAllData': {1:['baseData','m:Proto.SceneBaseData'],2:['playerData','m:Proto.ScenePlayerData'],3:['npcData','m:Proto.SceneNpcData'],4:['customData','m:Proto.SceneCustomData'],5:['entityData','m:Proto.SceneEntityData'],6:['compData','m:Proto.SceneCompsData'],7:['clientActionData','m:Proto.SceneClientActionData']},
  'Proto.SceneBaseData': {1:['sceneId','v'],2:['instanceId','v'],3:['resourceId','v'],4:['authorityUid','v'],5:['ownerUid','v'],6:['curTime','v'],7:['isPublicScene','v'],8:['lastPlayerExitTime','v'],9:['worldId','v']},
  'Proto.ScenePlayerData': {1:['syncDataList','rm:Proto.PlayerSyncData']},
  'Proto.SceneEntityData': {1:['dataList','rm:Proto.EntityData']},
  'Proto.SceneEntityDropNotify': {1:['dropSource','m:Proto.DropSource'],3:['fakeDropList','rm:Proto.FakeDrop'],4:['dropEntityList','rm:Proto.EntityData']},
  'Proto.PlayMoveReq': {1:['myPos','m:Proto.Pos'],2:['toPos','m:Proto.Pos'],3:['playGUID','v'],4:['npcGUID','v'],5:['playUID','v'],6:['newPos','m:Proto.PosF'],7:['version','v'],8:['actionData','b'],10:['mapID','v'],11:['moveSync','m:Proto.ClientMoveSync'],12:['moveId','v']},
  'Proto.Pos': {1:['x','v'],2:['y','v'],3:['dir','v']},
  'Proto.PosF': {1:['x','f'],2:['y','f'],3:['z','f'],4:['ang','v']},
  'Proto.SceneLocation': {1:['pos','m:Proto.PosF'],2:['entityGuid','v']},
  'Proto.WorldLocationData': {1:['position','m:Proto.Vector'],2:['rotation','m:Proto.Vector']},
  'Proto.PlaneLocationData': {1:['x','v'],2:['z','v'],3:['dir','v'],4:['isFinerGrid','v'],5:['planeId','v'],6:['planeEntityGuid','v']},
  'Proto.Vector': {1:['x','f'],2:['y','f'],3:['z','f']},
  'Proto.PlayerSyncData': {1:['playerUid','v'],2:['playerGuid','v'],3:['nickname','s'],4:['location','m:Proto.SceneLocation'],5:['model','m:Proto.PlayerModelData'],6:['avatarInfo','m:Proto.AvatarInfo'],7:['appearanceAttribData','m:Proto.AppearanceAttribData'],8:['authorityUid','v'],9:['isClientAuthorityLocked','v'],10:['finishBeginPlay','v'],11:['lockInfo','m:Proto.EntityLockInfo'],12:['titleList','rv'],13:['authorityGroupId','v'],14:['holdingSignData','m:Proto.PlayerHoldingSignData'],15:['moveId','v'],16:['currentToolCfgId','v'],17:['currentToolSkinCfgId','v'],18:['genderPreference','b'],19:['toolEquipCfgId','v'],20:['toolEquipSkinCfgId','v'],21:['otherHandEquipCfgId','v']},
  'Proto.DropSource': {1:['guid','v'],2:['configId','v'],3:['position','m:Proto.Vector'],4:['rotation','m:Proto.Vector']},
  'Proto.UseItemCropFertilizerParam': {1:['targetGuidList','rv'],2:['fertilizerConfigId','v'],3:['scarecrowEntityGuidList','rv']},
  'Proto.UseItemCropPlantParam': {1:['detail','b'],2:['detail','m:Proto.LocationData'],3:['detail','m:Proto.Uint64List']},
  'Proto.UseItemFavorBoxParam': {1:['npcCfgId','v']},
  'Proto.UseItemWateringCanParam': {1:['targetGuidList','rv'],2:['scarecrowEntityGuidList','rv']},
  'Proto.UseItemInsectRepellentParam': {1:['targetGuid','v'],2:['scarecrowEntityGuid','v']},
  'Proto.PackageExtension': {1:['itemIdCountMap','map'],2:['fromNpcId','v']},
  'Proto.FoodExtension': {1:['doneTime','v'],2:['flavorBitMask','v'],3:['rotTime','v'],4:['addStamina','v'],5:['buffEffectList','rm:Proto.BuffEffectInfo'],6:['eatEffectType','b'],7:['cookProficiencyLevel','v'],8:['selectedBuffIdList','rv'],9:['selectedBuffEntryList','rm:Proto.FoodBuffEntryInfo'],100:['buffEffectOpt','m:Proto.BuffEffectInfo']},
  'Proto.NpcHouseAnchorExtension': {1:['npcConfigId','v']},
  'Proto.PlantInfo': {1:['seedConfigId','v'],2:['waterStatus','b'],3:['seasonGradient','m:Proto.SeasonGradientInfo'],1001:['detail','m:Proto.TreeInfo'],1002:['detail','m:Proto.FlowerInfo']},
  'Proto.PhotoInfo': {1:['configId','v'],2:['param1','v'],3:['param2','v'],4:['param3','v']},
  'Proto.CreatureTankInfo': {1:['configId','v'],2:['creatureTankEntityGuid','v'],3:['creatureData','m:Proto.CreatureTankCreatureData']},
  'Proto.DestructibleHandheldInfo': {1:['configId','v'],2:['remainUseTimes','v']},
  'Proto.ItemFurnitureDyeingInfo': {1:['furnitureRegionDyeingInfoList','rm:Proto.FurnitureRegionDyeingInfo']},
  'Proto.ItemFunctionAreaInfo': {1:['functionAreaName','s']},
  'Proto.NpcSpecialInteractExtension': {1:['insectFightCount','v']},
  'Proto.ItemPlayerPhotoExtension': {1:['photoKey','s'],2:['birthdayTime','v']},
  'Proto.ItemCreatureTankExtension': {1:['creatureTankConfigId','v'],2:['creatureItem','m:Proto.Item']},
  'Proto.ItemGiftBoxExtension': {1:['giftItemId','v']},
  'Proto.ItemCropMarketUpExtension': {1:['periodId','v'],2:['expireTime','v']},
  'Proto.IdCountPair': {1:['id','v'],2:['count','v']},
  'Proto.ItemChangeCookParams': {1:['isFullyProficient','v'],2:['cookwareGuid','v']},
  'Proto.ItemChangeTimeDiaryDonationParams': {1:['trackerId','v']},
  'Proto.CookClientReport': {1:['failureType','v'],2:['relativeRecipeId','v'],3:['ingredientId','v']},
  'Proto.CountProgress': {1:['current','v'],2:['goal','v']},
  'Proto.CookSlotIngredientIdList': {1:['slotIndex','v'],2:['itemIdList','rv']},
  'Proto.TransportPointData': {2:['sceneId','v'],3:['pointGuid','v'],4:['sceneInstanceId','v']},
  'Proto.SceneIndex': {1:['sceneId','v'],2:['instanceId','v'],3:['worldId','v']},
  'Proto.SceneLoadingDoneReq': {1:['index','m:Proto.SceneIndex']},
  'Proto.CropPlantInfo': {1:['waterStatus','b'],2:['nutritionStatus','b'],3:['insectStatus','b'],4:['fruitsInfo','m:Proto.PlantFruitsInfo'],5:['seedConfigId','v'],6:['growthStage','v'],7:['round','v'],8:['friendOperationMask','v'],9:['isTodayWateredByNpc','v'],10:['fertilizationStatus','b'],11:['lastNpcWateringId','v'],12:['lastNpcWateringTime','v']},
  'Proto.FoodInfo': {1:['doneTime','v'],2:['flavorBitMask','v'],3:['starLevel','v'],4:['rotTime','v'],5:['recipeId','v'],6:['sellPrice','v'],7:['addStamina','v'],8:['buffEffectInfoList','rm:Proto.BuffEffectInfo'],9:['eatEffectType','b'],10:['cookProficiencyLevel','v'],11:['selectedBuffIdList','rv'],12:['selectedBuffEntryList','rm:Proto.FoodBuffEntryInfo'],100:['buffEffectOpt','m:Proto.BuffEffectInfo']},
  'Proto.NpcHouseAnchorInfo': {1:['npcConfigId','v']},
  'Proto.LocationData': {100:['detail','m:Proto.WorldLocationData'],101:['detail','m:Proto.PlaneLocationData']},
  'Proto.EntityPortalComponent': {101:['detail','m:Proto.EntityTransportPoint']},
  'Proto.EntitySlotsData': {1:['guidList','rv'],2:['localSlotList','rm:Proto.EntityLocalSlotData']},
  'Proto.TreeInfo': {1:['scarsAngleList','rv'],2:['fruitSlotList','rv'],3:['availableChoppingDropCount','v'],4:['availableShakingDropCount','v']},
  'Proto.EntitySize': {1:['x','v'],2:['y','v']},
  'Proto.Ownership': {1:['detail','b'],2:['detail','b'],3:['detail','b'],4:['detail','b']},
  'Proto.EntityChestInfo': {1:['items','m:Proto.RewardItems'],2:['isOneOff','v'],3:['isOpened','v']},
};

/** Maps wire command id to canonical protobuf message name. */
export const CMD_MESSAGE = {
  22: 'Proto.ProtoLimitConfigNotify',
  34: 'Proto.ProtoFreqLimitNotify',
  124: 'Proto.MapPlayAttackRsp',
  125: 'Proto.MapPlayAttackReq',
  178: 'Proto.PlaySellReq',
  317: 'Proto.PlaySellRsp',
  364: 'Proto.DailyObtainItemNotify',
  366: 'Proto.MultiNpcShopSellListNotify',
  902: 'Proto.ScenePointTransportReq',
  903: 'Proto.ScenePointTransportRsp',
  1619: 'Proto.UseItemReq',
  1620: 'Proto.UseItemRsp',
  1631: 'Proto.PlayerBagDataChangeNotify',
  3403: 'Proto.StaminaChangeNotify',
  3901: 'Proto.AllCookRecipeDataNotify',
  3902: 'Proto.CookRecipeDataChangeNotify',
  3931: 'Proto.FoodQuickBarNotify',
  3932: 'Proto.FoodQuickBarSetReq',
  3935: 'Proto.CookFinishBatchReq',
  3936: 'Proto.CookFinishBatchRsp',
  5001: 'Proto.SelfEnterSceneNotify',
  5015: 'Proto.SceneLoadingDoneRsp',
  5017: 'Proto.DestroyEntitiesNotify',
  5018: 'Proto.CreateEntitiesNotify',
  5031: 'Proto.SceneEscapeStuckRsp',
};

/** Maps canonical protobuf message name to known field-name entries. */
export const MESSAGE_NAMES = {
  22: 'Proto Limit Config Notify',
  34: 'Proto Freq Limit Notify',
  124: 'Map Play Attack Rsp',
  125: 'Map Play Attack Req',
  178: 'Play Sell Req',
  317: 'Play Sell Rsp',
  364: 'Daily Obtain Item Notify',
  366: 'Multi Npc Shop Sell List Notify',
  902: 'Scene Point Transport Req',
  903: 'Scene Point Transport Rsp',
  1619: 'Use Item Req',
  1620: 'Use Item Rsp',
  1631: 'Player Bag Data Change Notify',
  3403: 'Stamina Change Notify',
  3901: 'All Cook Recipe Data Notify',
  3902: 'Cook Recipe Data Change Notify',
  3931: 'Food Quick Bar Notify',
  3932: 'Food Quick Bar Set Req',
  3935: 'Cook Finish Batch Req',
  3936: 'Cook Finish Batch Rsp',
  5001: 'Self Enter Scene Notify',
  5015: 'Scene Loading Done Rsp',
  5017: 'Destroy Entities Notify',
  5018: 'Create Entities Notify',
  5031: 'Scene Escape Stuck Rsp',
};

/**
 * Return the protobuf message name for a numeric wire command id.
 * @param {number} cmdId wire command id
 * @returns {string|null} message name or null when unmapped
 */
export function messageForCmd(cmdId) { return CMD_MESSAGE[Number(cmdId)] || null; }


// Optional extended schema table generated locally from official CNRELWin1.0.0 descriptors.
// The JSON file is local-only (git-excluded); without it we keep the built-in subset above.
try {
  const extraRaw = JSON.parse(readFileSync(new URL('../data/proto-schema-extra.json', import.meta.url), 'utf8'));
  const extFields = extraRaw && typeof extraRaw.fieldTables === 'object' ? extraRaw.fieldTables : {};
  for (const [msgKey, offTbl] of Object.entries(extFields)) {
    const prevTbl = FIELD_TABLES[msgKey] || {};
    const mergedTbl = {};
    for (const [numStr, spec] of Object.entries(offTbl)) {
      const prev = prevTbl[numStr];
      mergedTbl[numStr] = [prev && prev[0] ? prev[0] : spec[0], spec[1]];
    }
    for (const [numStr, spec] of Object.entries(prevTbl)) {
      if (!(numStr in mergedTbl)) mergedTbl[numStr] = spec;
    }
    FIELD_TABLES[msgKey] = mergedTbl;
  }
  const extCmds = extraRaw && typeof extraRaw.cmdMessage === 'object' ? extraRaw.cmdMessage : {};
  for (const [cmdKey, msgKey] of Object.entries(extCmds)) {
    CMD_MESSAGE[Number(cmdKey)] = msgKey;
    if (!(cmdKey in MESSAGE_NAMES)) {
      MESSAGE_NAMES[cmdKey] = String(msgKey).replace(/^Proto\./, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
    }
  }
} catch {
  // Local extended schema absent or unreadable: fall back to built-in subset.
}
const MESSAGE_KEYS = Object.keys(FIELD_TABLES);
const SHORT_TO_KEY = new Map();
for (const k of MESSAGE_KEYS) {
  const short = k.split('.').pop();
  if (!SHORT_TO_KEY.has(short)) SHORT_TO_KEY.set(short, k);
}

/**
 * Resolve a message name or short alias to its table key.
 * @param {string} name message name or short name
 * @returns {string|null} canonical key or null
 */
export function resolveMessageKey(name) {
  if (!name) return null;
  if (FIELD_TABLES[name]) return name;
  const s = String(name);
  if (FIELD_TABLES['Proto.' + s]) return 'Proto.' + s;
  return SHORT_TO_KEY.get(s.split('.').pop()) || null;
}

/**
 * Strip the Proto namespace prefix for display labels.
 * @param {string} name message name
 * @returns {string} short label
 */
export function shortMessageName(name) {
  const key = resolveMessageKey(name) || String(name || '');
  return key.replace(/^Proto\./, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

function readVarint(buf, pos) {
  let value = 0n;
  let scale = 1n;
  let count = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    value += BigInt(b & 0x7f) * scale;
    if (!(b & 0x80)) return { value, pos };
    scale <<= 7n;
    if (count++ > 9) return null;
  }
  return null;
}

function numOrStr(v) {
  return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
}

function decodeMapEntry(buf, opts) {
  let key = null;
  let val = null;
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    if (!tag) return [null, null];
    pos = tag.pos;
    const no = Number(tag.value >> 3n);
    const wire = Number(tag.value & 7n);
    if (wire === 0) {
      const vr = readVarint(buf, pos);
      if (!vr) return [null, null];
      pos = vr.pos;
      const v = numOrStr(vr.value);
      if (no === 1) key = v;
      else if (no === 2) val = v;
    } else if (wire === 2) {
      const lr = readVarint(buf, pos);
      if (!lr) return [null, null];
      pos = lr.pos;
      const len = Number(lr.value);
      if (len < 0 || pos + len > buf.length) return [null, null];
      const raw = buf.subarray(pos, pos + len);
      pos += len;
      const maxBytes = opts.maxBytes ?? 64;
      const s = raw.length <= 128 ? raw.toString('utf8') : '';
      const printable = s && /^[\x20-\x7e]+$/.test(s);
      if (no === 1) key = printable ? s : '0x' + raw.subarray(0, maxBytes).toString('hex');
      else if (no === 2) val = printable ? s : '0x' + raw.subarray(0, maxBytes).toString('hex');
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return [null, null];
      pos += 4;
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return [null, null];
      pos += 8;
    } else {
      return [null, null];
    }
  }
  return [key, val];
}

function appendValue(out, name, value, spec, maxArray, counts) {
  const repeated = spec === 'map' || (spec && spec[0] === 'r' && spec.length > 1);
  if (repeated) {
    const n = (counts[name] || 0) + 1;
    counts[name] = n;
    if (n <= maxArray) {
      if (!Array.isArray(out.value[name])) out.value[name] = [];
      out.value[name].push(value);
    }
  } else {
    out.value[name] = value;
  }
}

/**
 * Decode a protobuf body into a plain value tree plus diagnostic metadata.
 * Unknown field numbers are reported in unknown and never cause rejection.
 * @param {string} messageName canonical message name
 * @param {Buffer} buf protobuf body bytes
 * @param {object} [opts] decode caps (maxArray, maxDepth, maxBytes)
 * @returns {{value:object, fields:Array, unknown:Array}|null} decoded result or null on wire error
 */
export function decodeSchema(messageName, buf, opts = {}) {
  const key = resolveMessageKey(messageName);
  if (!key || !buf) return null;
  const depth = opts._depth || 0;
  const maxDepth = opts.maxDepth ?? 5;
  const maxArray = opts.maxArray ?? 32;
  const maxBytes = opts.maxBytes ?? 64;
  const subOpts = { ...opts, _depth: depth + 1, maxDepth, maxArray, maxBytes };
  const table = FIELD_TABLES[key];
  const out = { message: key, value: {}, fields: [], unknown: [], counts: {} };
  let pos = 0;
  try {
    while (pos < buf.length) {
      const tag = readVarint(buf, pos);
      if (!tag) return null;
      pos = tag.pos;
      const no = Number(tag.value >> 3n);
      const wire = Number(tag.value & 7n);
      if (!no) return null;
      const info = table[no];
      if (!info) out.unknown.push(no);
      const name = info ? info[0] : '?f' + no;
      const spec = info ? info[1] : 'b';
      let value;
      if (wire === 0) {
        const vr = readVarint(buf, pos);
        if (!vr) return null;
        pos = vr.pos;
        value = numOrStr(vr.value);
      } else if (wire === 5) {
        if (pos + 4 > buf.length) return null;
        value = spec === 'f' ? buf.readFloatLE(pos) : buf.readUInt32LE(pos);
        pos += 4;
      } else if (wire === 1) {
        if (pos + 8 > buf.length) return null;
        value = spec === 'd' ? buf.readDoubleLE(pos) : buf.readBigUInt64LE(pos).toString();
        pos += 8;
      } else if (wire === 2) {
        const lr = readVarint(buf, pos);
        if (!lr) return null;
        pos = lr.pos;
        const len = Number(lr.value);
        if (!Number.isFinite(len) || len < 0 || pos + len > buf.length) return null;
        const slice = buf.subarray(pos, pos + len);
        pos += len;
        if (spec.startsWith('m:') || spec.startsWith('rm:')) {
          const subName = spec.slice(spec.indexOf(':') + 1);
          if (depth < maxDepth) {
            const sub = decodeSchema(subName, slice, subOpts);
            if (sub) {
              // Nested messages decode to plain objects; propagate nested
              // unknown field numbers so validate/drift checks see them.
              for (const u of sub.unknown) {
                if (!out.unknown.includes(u)) out.unknown.push(u);
              }
              value = sub.value;
            } else {
              value = { __undecoded: subName, __hex: slice.subarray(0, maxBytes).toString('hex') };
            }
          } else {
            value = { __maxDepth: subName, __len: slice.length };
          }
        } else if (spec === 'map') {
          value = decodeMapEntry(slice, subOpts);
        } else if (spec === 's' || spec === 'rs') {
          value = slice.toString('utf8');
        } else if (spec === 'b' || spec === 'rb') {
          value = slice.length <= maxBytes * 2
            ? slice.toString('hex')
            : slice.subarray(0, maxBytes).toString('hex') + '...(' + slice.length + 'B)';
        } else if (spec === 'rv' || spec === 'rd' || spec === 'rf') {
          const arr = [];
          let p = 0;
          if (spec === 'rd') {
            // packed repeated double: 8-byte little-endian floats, never varints
            while (p + 8 <= slice.length && arr.length < 256) { arr.push(slice.readDoubleLE(p)); p += 8; }
          } else if (spec === 'rf') {
            // packed repeated float: 4-byte little-endian floats
            while (p + 4 <= slice.length && arr.length < 256) { arr.push(slice.readFloatLE(p)); p += 4; }
          } else {
            while (p < slice.length) {
              const pr = readVarint(slice, p);
              if (!pr) break;
              p = pr.pos;
              arr.push(numOrStr(pr.value));
              if (arr.length >= 256) break;
            }
          }
          value = arr;
          for (const item of arr) appendValue(out, name, item, 'rv', maxArray, out.counts);
          continue;
        } else {
          value = slice.subarray(0, maxBytes).toString('hex');
        }
      } else {
        return null;
      }
      out.fields.push({ no, name, value });
      appendValue(out, name, value, spec, maxArray, out.counts);
    }
  } catch {
    return null;
  }
  return out;
}

function fmtValue(v, depth = 0) {
  if (v === null || v === undefined) return '?';
  if (typeof v === 'bigint') return v.toString();
  if (Array.isArray(v)) {
    if (v.length && Array.isArray(v[0]) && v[0].length === 2) {
      return '{' + v.slice(0, 4).map(([k, x]) => `${k}=${fmtValue(x, depth + 1)}`).join(',') + (v.length > 4 ? ',...' : '') + '}';
    }
    const head = v.slice(0, 2).map((x) => fmtValue(x, depth + 1)).join(',');
    let body = '';
    if (v.length) body = ': ' + head + (v.length > 2 ? ',...' : '');
    return '[' + v.length + body + ']';
  }
  if (typeof v === 'object') {
    if (depth >= 2) return '{...}';
    const keys = Object.keys(v).filter((k) => !k.startsWith('__'));
    if (!keys.length) return '{}';
    return '{' + keys.slice(0, 8).map((k) => `${k}=${fmtValue(v[k], depth + 1)}`).join(' ') + (keys.length > 8 ? ' ...' : '') + '}';
  }
  if (typeof v === 'string') return v.length > 40 ? v.slice(0, 40) + '...' : v;
  if (typeof v === 'number') return Number.isInteger(v) ? String(v) : String(Math.round(v * 1000) / 1000);
  return String(v);
}

/**
 * Produce a compact human-readable summary of a protobuf body.
 * @param {string} messageName canonical message name
 * @param {Buffer} buf protobuf body bytes
 * @param {object} [opts] summary caps
 * @returns {string} compact summary text
 */
export function summarizeSchema(messageName, buf, opts = {}) {
  const decoded = decodeSchema(messageName, buf, opts);
  if (!decoded) return null;
  const limit = opts.limit ?? 12;
  const parts = [];
  for (const f of decoded.fields.slice(0, limit)) {
    parts.push(`${f.name}=${fmtValue(f.value)}`);
  }
  if (decoded.fields.length > limit) parts.push(`...+${decoded.fields.length - limit}`);
  if (decoded.unknown.length) parts.push(`?unknown=${decoded.unknown.join(',')}`);
  return parts.join(' ') || '(empty)';
}

/**
 * Check whether a wire body is structurally compatible with a message table.
 * @param {string} messageName canonical message name
 * @param {Buffer} buf protobuf body bytes
 * @returns {{ok:boolean, reason?:string}} validation result
 */
export function validateMessageBody(messageName, buf) {
  const decoded = decodeSchema(messageName, buf);
  if (!decoded) return { ok: false, reason: 'body does not decode as protobuf', decoded: null };
  if (decoded.unknown.length) {
    return { ok: false, reason: 'unknown field(s) ' + decoded.unknown.join(','), decoded };
  }
  return { ok: true, reason: null, decoded };
}

// Retcode handling recovered from NetHandler.IsGloballyEscapedRetcode /
// IsEscapeRetCode (see decomp 07-docs/DESIGN.md section 4).
// Official names from CNRELWin1.0.0 retcode.proto (verified numbers).
export const RET_CODE_NAMES = {
  0: 'RET_SUCC', 3: 'RET_FREQUENT', 6: 'RET_SYSTEM_BUSY', 43: 'RET_PROTO_FREQ_LIMIT',
  143: 'RET_PLAYER_NOT_IN_SCENE', 145: 'RET_PLAYER_STAMINA_NOT_ENOUGH', 146: 'RET_NO_PERMISSION',
  147: 'RET_SCENE_IN_EDITING_STATUS', 151: 'RET_PLAYER_BAG_FULL', 179: 'RET_INTERACT_DISTANCE_EXCEED',
  180: 'RET_PLAYER_OP_NOT_ALLOWED_IN_SCENE', 504: 'RET_ENTITY_NOT_EXIST', 506: 'RET_PLAYER_IS_SWITCHING_SCENE',
  514: 'RET_ENTITY_TAKE_SLOT_NO_CHANGE', 548: 'RET_SCENE_ENTITY_LOCATION_IS_NOT_FREE',
  582: 'RET_SCENE_TRANSPORT_POINT_ENTITY_NOT_FOUND', 601: 'RET_ITEM_NOT_EXIST', 609: 'RET_ITEM_COUNT_NOT_ENOUGH',
  15001: 'RET_COOK_COOKWARE_ENTITY_NOT_FOUND', 15029: 'RET_COOK_REQ_STOVE_ENTITY_NOT_EXIST',
};
export function retcodeName(code) {
  const n = Number(code);
  return Object.prototype.hasOwnProperty.call(RET_CODE_NAMES, n) ? RET_CODE_NAMES[n] : null;
}
const ESCAPED_SINGLE = new Set([
  0x19a, 0x19b, 0x271, 0x322, 0x4b2, 0x1b64, 0x244c,
  0x6979, 0x88ba, 0xc0ac, 0xc0ad, 0xa413, 0xb093,
]);
/**
 * Return whether a return code is a non-fatal global/escape code.
 * @param {number} ret return code
 * @returns {boolean} true when non-fatal
 */
export function isGloballyEscapedRetcode(ret) {
  let n = Number(ret);
  if (!Number.isFinite(n)) return false;
  if (n < 0) n = n >>> 0;
  if (n >= 0x1f8 && n <= 0x224) {
    const idx = n - 0x1f8;
    const mask = 0x100000000401n;
    return ((mask >> BigInt(idx)) & 1n) === 1n;
  }
  return ESCAPED_SINGLE.has(n);
}

/**
 * Return whether a return code is non-fatal for a specific command.
 * @param {number} cmdId command id
 * @param {number} ret return code
 * @returns {boolean} true when non-fatal
 */
export function isEscapeRetcode(cmdId, ret) {
  if (isGloballyEscapedRetcode(ret)) return true;
  const n = Number(ret);
  const cmd = Number(cmdId);
  if (!Number.isFinite(n)) return false;
  if (cmd === 5007 && ((n >>> 0) === 0xffffffff || n === -1)) return true; // QuerySceneBriefDataRsp
  if (cmd === 11473 && ((n & ~1) === 0xc116)) return true; // ActivityCenterReportExternalFinishViewRsp
  if (cmd === 8319 && [3, 6, 0x8e, 0x6597].includes(n)) return true; // QueryFriendCropMarketInfoRsp
  return false;
}
